// Static rules: patterns in CI configuration and scripts that usually cost
// wall time. They are heuristics over text. A finding is a place to look and
// measure, not a verdict.
import { parseDuration } from "./util.js";

export type Severity = "high" | "medium" | "low";

export interface RuleInfo {
  id: string;
  severity: Severity;
  title: string;
  why: string;
  fix: string;
  doc: string;
}

export interface Hit {
  rule: string;
  file: string;
  line: number;
  excerpt: string;
  /** Overrides the rule's default severity for this hit. */
  severity?: Severity;
}

export const RULES: Record<string, RuleInfo> = {
  "fixed-timeout": {
    id: "fixed-timeout",
    severity: "high",
    title: "fixed timeout around a command",
    why: "The number is a guess. On a slow day it kills a healthy step near the end, and the rerun repeats all of it.",
    fix: "Make the limit soft: `holy-time-is-money wait-active --limit <same> -- <cmd>` extends while the process tree works and stops it when idle or at a hard cap.",
    doc: "watching.md#activity-based-timeouts",
  },
  "sleep-in-loop": {
    id: "sleep-in-loop",
    severity: "high",
    title: "long sleep inside a polling loop",
    why: "Every pass waits the full sleep for a change that may have happened in the first second.",
    fix: "Wait for the event: `holy-time-is-money wait-file <state file> --timeout <old sleep>`, or poll every 1-5 s with the old sleep as the maximum.",
    doc: "watching.md#event-waits-instead-of-sleeps",
  },
  "long-sleep": {
    id: "long-sleep",
    severity: "medium",
    title: "long fixed sleep",
    why: "A fixed sleep is the worst case, paid every time. It is also too short on the day the machine is slow.",
    fix: "Wait for the condition (port open, file present, health check green) with a short poll and a timeout.",
    doc: "watching.md#event-waits-instead-of-sleeps",
  },
  "clean-build": {
    id: "clean-build",
    severity: "medium",
    title: "build starts from scratch every time",
    why: "A clean before each build throws away incremental state and caches. Right for a release proof, expensive in an edit loop.",
    fix: "Keep clean builds for release and evidence runs; let everyday runs be incremental. If the clean hides a correctness problem in the incremental build, fix that problem.",
    doc: "builds.md#full-builds-only-for-proof",
  },
  "blanket-retry": {
    id: "blanket-retry",
    severity: "low",
    title: "blanket retry of a whole step or suite",
    why: "A retry hides a flaky test and multiplies the run time of every real failure.",
    fix: "Quarantine known-flaky tests with evidence and retry only those; let everything else fail on the first red.",
    doc: "tests.md#flaky-test-quarantine-with-evidence",
  },
  "gha-no-concurrency": {
    id: "gha-no-concurrency",
    severity: "medium",
    title: "workflow has no concurrency group",
    why: "A second push to the same branch starts a second run while the first, now superseded, keeps running to the end.",
    fix: "Add `concurrency: { group: ${{ github.workflow }}-${{ github.ref }}, cancel-in-progress: true }` (keep it off for release and deploy workflows).",
    doc: "runners-and-queues.md#do-not-create-the-queue",
  },
  "gha-no-dependency-cache": {
    id: "gha-no-dependency-cache",
    severity: "medium",
    title: "toolchain set up without a dependency cache",
    why: "Every run downloads and installs the same dependencies again.",
    fix: "Turn on the cache of the setup action (`cache: npm`, `cache: pip`, `cache: gradle`) or add an `actions/cache` step keyed on the lockfile. Then check it with cache-doctor.",
    doc: "runners-and-queues.md#ci-caches-on-your-own-runners",
  },
  "gha-rust-no-cache": {
    id: "gha-rust-no-cache",
    severity: "medium",
    title: "cargo runs without a build cache",
    why: "Every run compiles the whole dependency tree again.",
    fix: "Cache `~/.cargo` and `target/` keyed on Cargo.lock and the toolchain (for example with a rust-cache action or sccache).",
    doc: "builds.md#shared-build-caches",
  },
  "gha-fail-fast-off": {
    id: "gha-fail-fast-off",
    severity: "low",
    title: "matrix runs with fail-fast off",
    why: "After the first red job the run can no longer go green, but every sibling still runs to the end.",
    fix: "Leave fail-fast on for gating runs. Turn it off only where you want the complete list of failures, and say so in a comment.",
    doc: "tests.md#fail-fast-across-shards",
  },
  "gha-no-path-filter": {
    id: "gha-no-path-filter",
    severity: "low",
    title: "workflow runs for every change",
    why: "A change that touches only documentation runs the same jobs as a change to the code.",
    fix: "Map each job to the paths it depends on (`paths:` on the trigger, or a changed-files step) and skip jobs the change cannot affect.",
    doc: "tests.md#changed-path-selection",
  },
  "gha-no-timeout": {
    id: "gha-no-timeout",
    severity: "low",
    title: "no job timeout set",
    why: "A hung job holds its runner until the platform default (6 hours on GitHub-hosted runners).",
    fix: "Set `timeout-minutes` per job as the hard cap, and use an activity-based limit inside long steps.",
    doc: "watching.md#hang-and-stall-detection",
  },
};

const DURATION = /^\d+(?:\.\d+)?[smhd]?$/;

/** `timeout [options] <duration> <command>` with a literal duration. Returns seconds or null. */
export function fixedTimeoutSeconds(line: string): number | null {
  const m = /(?:^|[\s;&|("'`])g?timeout\s+(.*)$/.exec(line);
  if (!m) return null;
  const tokens = m[1]!.trim().split(/\s+/);
  let i = 0;
  while (i < tokens.length && tokens[i]!.startsWith("-")) {
    const t = tokens[i]!;
    // -k 10 and -s KILL take a separate value; --kill-after=10 does not.
    i += (t === "-k" || t === "-s" || t === "--kill-after" || t === "--signal") ? 2 : 1;
  }
  const dur = tokens[i];
  if (dur === undefined || !DURATION.test(dur) || tokens[i + 1] === undefined) return null;
  return parseDuration(dur);
}

/** The longest literal `sleep N` on the line, in seconds (0 when none). */
export function sleepSeconds(line: string): number {
  let longest = 0;
  for (const m of line.matchAll(/(?:^|[\s;&|("'`])sleep\s+(\d+(?:\.\d+)?[smhd]?)(?![\w.])/g)) {
    longest = Math.max(longest, parseDuration(m[1]!));
  }
  return longest;
}

const CLEAN = [
  /\bcargo\s+clean\b/,
  /\b(?:gradlew?|mvnw?|mvn)\b[^#\n]*\sclean\b/,
  /\bxcodebuild\b[^#\n]*\sclean\b/,
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+[^#\n]*(?:node_modules|target|DerivedData|\.gradle|Pods)\b/,
  /\bdocker\s+(?:buildx\s+)?build\b[^#\n]*--no-cache\b/,
  /\bgit\s+clean\s+-[a-zA-Z]*x/,
  /\bmake\s+clean\b/,
];

const RETRY = [
  /nick-fields\/retry/,
  /--reruns[= ]\d/,
  /\b(?:test|jest|vitest|playwright|mocha|cypress)\b.*--retries[= ][1-9]/,
  /--flaky-test-attempts[= ]\d/,
  /\bfor\s+\w+\s+in\s+1\s+2\s+3\b.*\b(?:test|build)\b/,
];

const isComment = (line: string): boolean => /^\s*(#|\/\/)/.test(line);

/** Rules that apply to any script-like text, one line at a time. */
export function scanLines(file: string, text: string, opts: { minTimeout?: number; minSleep?: number } = {}): Hit[] {
  const minTimeout = opts.minTimeout ?? 60;
  const minSleep = opts.minSleep ?? 30;
  const hits: Hit[] = [];
  const lines = text.split("\n");
  let loopDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isComment(line)) continue;
    const excerpt = line.trim().slice(0, 140);
    // Track shell loops: "while ...; do" / "until" / "for" open, "done" closes.
    const opens = (line.match(/(?:^|[\s;|&])(?:while|until|for)\s/g) ?? []).length;
    const closes = (line.match(/(?:^|[\s;])done\b/g) ?? []).length;
    const inLoop = loopDepth > 0 || opens > 0;
    loopDepth = Math.max(0, loopDepth + opens - closes);

    const t = fixedTimeoutSeconds(line);
    if (t !== null && t >= minTimeout) hits.push({ rule: "fixed-timeout", file, line: i + 1, excerpt });

    const s = sleepSeconds(line);
    if (s >= minSleep) hits.push({ rule: inLoop ? "sleep-in-loop" : "long-sleep", file, line: i + 1, excerpt });

    if (CLEAN.some((re) => re.test(line))) hits.push({ rule: "clean-build", file, line: i + 1, excerpt });
    if (RETRY.some((re) => re.test(line))) hits.push({ rule: "blanket-retry", file, line: i + 1, excerpt });
  }
  return hits;
}

function stripYamlComments(text: string): string {
  return text
    .split("\n")
    .map((l) => (/^\s*#/.test(l) ? "" : l))
    .join("\n");
}

function lineOf(text: string, re: RegExp): number {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) if (re.test(lines[i]!)) return i + 1;
  return 1;
}

/** Rules for one GitHub Actions workflow file. Text heuristics, no YAML parser. */
export function scanWorkflow(file: string, raw: string): Hit[] {
  const text = stripYamlComments(raw);
  const lines = text.split("\n");
  const hits: Hit[] = [];
  const onCode = /^\s*(?:-\s*)?(?:push|pull_request|pull_request_target)\s*:?\s*$|^\s*on\s*:\s*\[?[^#\n]*\b(?:push|pull_request)\b/m.test(text);
  // Cancelling a superseded release or deploy half-way is not a saving.
  const isRelease = /release|deploy|publish/i.test(file.split("/").pop() ?? "");

  if (onCode && !isRelease && !/^\s*concurrency\s*:/m.test(text)) {
    hits.push({ rule: "gha-no-concurrency", file, line: lineOf(text, /^\s*on\s*:|^\s*"on"\s*:/), excerpt: "no `concurrency:` key" });
  }
  if (onCode && !/^\s*-?\s*paths(?:-ignore)?\s*:/m.test(text) && !/paths-filter|changed-files/.test(text)) {
    hits.push({ rule: "gha-no-path-filter", file, line: lineOf(text, /^\s*on\s*:|^\s*"on"\s*:/), excerpt: "no `paths:` filter and no changed-files step" });
  }
  if (/^\s*jobs\s*:/m.test(text) && !/timeout-minutes\s*:/.test(text)) {
    hits.push({ rule: "gha-no-timeout", file, line: lineOf(text, /^\s*jobs\s*:/), excerpt: "no `timeout-minutes:` on any job" });
  }
  const hasCacheStep = /actions\/cache(?:\/restore)?@|rust-cache|sccache/.test(text);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/fail-fast\s*:\s*false/.test(line)) {
      hits.push({ rule: "gha-fail-fast-off", file, line: i + 1, excerpt: line.trim() });
    }
    const setup = /^(\s*)(-\s*)?uses\s*:\s*actions\/setup-(node|python|java)@/.exec(line);
    if (setup && !hasCacheStep) {
      // The step runs from its "- " line to the next list item at the same or a shallower indent.
      let start = i;
      while (start > 0 && !/^\s*-\s/.test(lines[start]!)) start--;
      const indent = /^\s*/.exec(lines[start]!)![0].length;
      let end = i + 1;
      while (end < lines.length) {
        const l = lines[end]!;
        if (l.trim().length > 0) {
          const ind = /^\s*/.exec(l)![0].length;
          if (ind < indent || (ind === indent && /^\s*-\s/.test(l))) break;
        }
        end++;
      }
      const block = lines.slice(start, end).join("\n");
      if (!/^\s*cache\s*:/m.test(block)) {
        hits.push({ rule: "gha-no-dependency-cache", file, line: i + 1, excerpt: line.trim() });
      }
    }
  }
  if (!hasCacheStep) {
    const cargo = lines.findIndex((l) => /\bcargo\s+(?:build|test|check|clippy|nextest)\b/.test(l));
    if (cargo >= 0) hits.push({ rule: "gha-rust-no-cache", file, line: cargo + 1, excerpt: lines[cargo]!.trim().slice(0, 140) });
  }
  return hits;
}
