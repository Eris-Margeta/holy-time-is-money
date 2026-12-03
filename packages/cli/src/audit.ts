// audit: scan CI configuration, scripts, logs and the wall-time ledger for
// waste, and rank what it finds. Measured waste (from the ledger and logs)
// comes first, with its cost. Patterns found only in configuration follow,
// marked "not measured": they tell you where to look, not what you will save.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { collectLogFiles, diagnose, isSick, parseLog, type Observation } from "./cacheDoctor.js";
import { DEFAULT_LEDGER, isComparableKey, readLedger, type Run } from "./ledger.js";
import { RULES, scanLines, scanWorkflow, type Hit, type Severity } from "./rules.js";
import { DOCS, fmtDur, one, parseArgs, UsageError, walk } from "./util.js";

export interface Finding {
  rule: string;
  title: string;
  severity: Severity;
  /** True when the cost comes from the ledger or logs rather than from a pattern in a config. */
  measured: boolean;
  /** Wall seconds attributed to this finding inside the observed window; null when unknown. */
  seconds: number | null;
  /** How often it happened (measured) or how many places match (static). */
  count: number;
  detail: string;
  locations: string[];
  why: string;
  fix: string;
  doc: string;
}

export interface AuditReport {
  root: string;
  scanned: { configs: number; logs: number; ledgerRuns: number; ledgerDays: number };
  findings: Finding[];
}

const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 64 * 1024 * 1024;

function isScriptLike(path: string): boolean {
  const name = basename(path);
  return (
    /\.(sh|bash|zsh|mk)$/.test(name) ||
    /^(Makefile|makefile|GNUmakefile|justfile|Justfile|Jenkinsfile|Dockerfile.*|Earthfile)$/.test(name) ||
    /^(\.gitlab-ci|azure-pipelines|bitbucket-pipelines|\.travis|appveyor)\.ya?ml$/.test(name) ||
    /[\\/]\.(circleci|buildkite|github[\\/]workflows|github[\\/]actions[\\/][^\\/]+)[\\/][^\\/]+\.ya?ml$/.test(path)
  );
}

const isWorkflow = (path: string): boolean => /[\\/]\.github[\\/]workflows[\\/][^\\/]+\.ya?ml$/.test(path);

function scanConfigs(root: string): { hits: Hit[]; files: number } {
  const hits: Hit[] = [];
  let files = 0;
  for (const path of walk(root)) {
    const rel = relative(root, path) || basename(path);
    const name = basename(path);
    let text: string;
    try {
      if (statSync(path).size > MAX_CONFIG_BYTES) continue;
      if (name === "package.json") {
        const scripts = (JSON.parse(readFileSync(path, "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
        files++;
        for (const [key, value] of Object.entries(scripts)) {
          if (typeof value !== "string") continue;
          for (const h of scanLines(rel, value)) hits.push({ ...h, file: `${rel} (scripts.${key})`, line: 0 });
        }
        continue;
      }
      if (!isScriptLike(path)) continue;
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    files++;
    hits.push(...scanLines(rel, text));
    if (isWorkflow(path)) hits.push(...scanWorkflow(rel, text));
  }
  return { hits, files };
}

function staticFindings(hits: Hit[]): Finding[] {
  const byRule = new Map<string, Hit[]>();
  for (const h of hits) byRule.set(h.rule, [...(byRule.get(h.rule) ?? []), h]);
  const out: Finding[] = [];
  for (const [id, list] of byRule) {
    const rule = RULES[id]!;
    out.push({
      rule: id,
      title: rule.title,
      severity: rule.severity,
      measured: false,
      seconds: null,
      count: list.length,
      detail: `${list.length} place${list.length === 1 ? "" : "s"}`,
      locations: list.map((h) => `${h.file}${h.line > 0 ? `:${h.line}` : ""}  ${h.excerpt}`),
      why: rule.why,
      fix: rule.fix,
      doc: `${DOCS}/${rule.doc}`,
    });
  }
  return out;
}

/** What the ledger shows: repeats on identical input, time in red runs, kills, flaky labels. */
export function ledgerFindings(runs: Run[]): Finding[] {
  const out: Finding[] = [];
  if (runs.length === 0) return out;
  const groups = new Map<string, Run[]>();
  for (const r of runs) {
    if (!isComparableKey(r.key)) continue;
    const k = `${r.label}\u0000${r.key}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }

  // 1. Repeats: runs after a green run with the same label and the same input key.
  let repeatSec = 0;
  let repeatCount = 0;
  const repeatBy = new Map<string, { n: number; sec: number }>();
  // 2. Flaky evidence: same label, same input, both a pass and a failure.
  const flaky = new Map<string, { pass: number; fail: number }>();
  for (const list of groups.values()) {
    const label = list[0]!.label;
    let seenGreen = false;
    for (const r of list) {
      if (seenGreen) {
        repeatSec += r.seconds;
        repeatCount++;
        const b = repeatBy.get(label) ?? { n: 0, sec: 0 };
        repeatBy.set(label, { n: b.n + 1, sec: b.sec + r.seconds });
      }
      if (r.rc === 0) seenGreen = true;
    }
    const pass = list.filter((r) => r.rc === 0).length;
    const fail = list.filter((r) => r.rc !== 0 && r.rc !== 124).length;
    if (pass > 0 && fail > 0) {
      const f = flaky.get(label) ?? { pass: 0, fail: 0 };
      flaky.set(label, { pass: f.pass + pass, fail: f.fail + fail });
    }
  }
  if (repeatCount > 0) {
    const top = [...repeatBy.entries()].sort((a, b) => b[1].sec - a[1].sec);
    out.push({
      rule: "repeat-on-identical-input",
      title: "work repeated on identical input after it had passed",
      severity: "high",
      measured: true,
      seconds: repeatSec,
      count: repeatCount,
      detail: `${repeatCount} run${repeatCount === 1 ? "" : "s"}, ${fmtDur(repeatSec)}`,
      locations: top.map(([label, v]) => `${label}: ${v.n} repeat${v.n === 1 ? "" : "s"}, ${fmtDur(v.sec)}`),
      why: "The same label ran again on the same input key after a green run. Nothing that could change the result had changed.",
      fix: "Reuse the pass: key a green marker on the inputs (content hash + tool versions) and skip when it exists. Evidence and release runs bypass it.",
      doc: `${DOCS}/tests.md#per-sha-pass-reuse`,
    });
  }
  if (flaky.size > 0) {
    const fails = [...flaky.values()].reduce((a, f) => a + f.fail, 0);
    out.push({
      rule: "flaky-evidence",
      title: "same input, different result",
      severity: "medium",
      measured: true,
      seconds: null,
      count: fails,
      detail: `${flaky.size} label${flaky.size === 1 ? "" : "s"} both passed and failed on an identical input key`,
      locations: [...flaky.entries()].map(([label, f]) => `${label}: ${f.pass} pass, ${f.fail} fail on identical input`),
      why: "A run that passes and fails on the same input is not deterministic. Each failure costs a rerun and trust in red.",
      fix: "Find the test, quarantine it with this evidence attached, and fix or delete it by a set date.",
      doc: `${DOCS}/tests.md#flaky-test-quarantine-with-evidence`,
    });
  }

  // 3. Kills by a time limit (exit code 124).
  const kills = runs.filter((r) => r.rc === 124);
  if (kills.length > 0) {
    const sec = kills.reduce((a, r) => a + r.seconds, 0);
    const by = new Map<string, number>();
    for (const r of kills) by.set(r.label, (by.get(r.label) ?? 0) + 1);
    out.push({
      rule: "timeout-kill",
      title: "runs killed by a time limit",
      severity: "high",
      measured: true,
      seconds: sec,
      count: kills.length,
      detail: `${kills.length} kill${kills.length === 1 ? "" : "s"}, ${fmtDur(sec)} of work thrown away`,
      locations: [...by.entries()].sort((a, b) => b[1] - a[1]).map(([label, n]) => `${label}: ${n} kill${n === 1 ? "" : "s"} (rc=124)`),
      why: "Each kill discards the run so far. If the step was still working, the limit was wrong, not the step.",
      fix: "Use an activity-based limit (wait-active). If the step really hangs, the hard cap still stops it.",
      doc: `${DOCS}/watching.md#activity-based-timeouts`,
    });
  }

  // 4. Time inside runs that ended red. Not all of it is waste; it is the size of the prize.
  const red = runs.filter((r) => r.rc !== 0 && r.rc !== 124);
  if (red.length > 0) {
    const sec = red.reduce((a, r) => a + r.seconds, 0);
    const by = new Map<string, { n: number; sec: number }>();
    for (const r of red) {
      const b = by.get(r.label) ?? { n: 0, sec: 0 };
      by.set(r.label, { n: b.n + 1, sec: b.sec + r.seconds });
    }
    out.push({
      rule: "red-run-time",
      title: "wall time inside runs that ended red",
      severity: "medium",
      measured: true,
      seconds: sec,
      count: red.length,
      detail: `${red.length} of ${runs.length} runs red, ${fmtDur(sec)}`,
      locations: [...by.entries()].sort((a, b) => b[1].sec - a[1].sec).map(([label, v]) => `${label}: ${v.n} red, ${fmtDur(v.sec)}`),
      why: "A red run is paid in full unless it stops at the first failure. This is an upper bound, not all of it is avoidable.",
      fix: "Fail fast across shards, run cheap and often-red checks first, and reproduce one failing test before the next full run.",
      doc: `${DOCS}/tests.md#fail-fast-across-shards`,
    });
  }
  return out;
}

const KILL_LINE = /\brc=124\b|exit(?:ed with)? (?:code|status):? 124\b|exceeded the maximum execution time|\bhas timed out\b|\btimed out after \d/i;

function logFindings(files: string[]): { findings: Finding[]; read: number } {
  const runs: Observation[][] = [];
  const killBy = new Map<string, number>();
  let read = 0;
  for (const f of files) {
    let text: string;
    try {
      if (statSync(f).size > MAX_LOG_BYTES) continue;
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    read++;
    runs.push(parseLog(text));
    let kills = 0;
    for (const line of text.split("\n")) if (KILL_LINE.test(line)) kills++;
    if (kills > 0) killBy.set(f, kills);
  }
  const findings: Finding[] = [];
  const sick = diagnose(runs).filter(isSick);
  if (sick.length > 0) {
    findings.push({
      rule: "cache-does-nothing",
      title: "cache that never hits or never stores",
      severity: "high",
      measured: true,
      seconds: null,
      count: sick.length,
      detail: `${sick.length} cache${sick.length === 1 ? "" : "s"}; every run pays the full cost`,
      locations: sick.map((d) => `${d.cache}: ${d.verdict} (hits=${d.hits} misses=${d.misses} stored=${d.stored ?? "?"} over ${d.observations} run(s))`),
      why: "Nothing fails when a cache does nothing, so it can stay broken for a long time. The counters are the only signal.",
      fix: "Fix the write path or the key, then add a test that runs twice and asserts hits on run 2 (`cache-doctor --twice`).",
      doc: `${DOCS}/tests.md#the-cache-that-never-stores`,
    });
  }
  if (killBy.size > 0) {
    const total = [...killBy.values()].reduce((a, n) => a + n, 0);
    findings.push({
      rule: "timeout-kill-in-logs",
      title: "time-limit kills in logs",
      severity: "high",
      measured: true,
      seconds: null,
      count: total,
      detail: `${total} line${total === 1 ? "" : "s"} report a kill by a time limit`,
      locations: [...killBy.entries()].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f}: ${n}`),
      why: "Each one is a run that was thrown away. Check whether the step was still working when it was killed.",
      fix: "Use an activity-based limit (wait-active) and keep a hard cap for real hangs.",
      doc: `${DOCS}/watching.md#activity-based-timeouts`,
    });
  }
  return { findings, read };
}

const WEIGHT: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

export function rank(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    if (a.measured !== b.measured) return a.measured ? -1 : 1;
    if (a.measured) {
      const as = a.seconds ?? -1;
      const bs = b.seconds ?? -1;
      if (as !== bs) return bs - as;
    }
    return WEIGHT[b.severity] - WEIGHT[a.severity] || b.count - a.count || a.rule.localeCompare(b.rule);
  });
}

export function audit(root: string, opts: { logs?: string[]; ledger?: string } = {}): AuditReport {
  const { hits, files } = scanConfigs(root);
  const findings = staticFindings(hits);
  let logs = 0;
  if (opts.logs && opts.logs.length > 0) {
    const r = logFindings(collectLogFiles(opts.logs));
    findings.push(...r.findings);
    logs = r.read;
  }
  let runs: Run[] = [];
  const ledgerPath = opts.ledger ?? join(root, DEFAULT_LEDGER);
  if (existsSync(ledgerPath)) {
    runs = readLedger(ledgerPath);
    findings.push(...ledgerFindings(runs));
  } else if (opts.ledger) {
    throw new UsageError(`no such ledger: ${opts.ledger}`);
  }
  const days = runs.length > 1 ? (runs[runs.length - 1]!.at - runs[0]!.at) / 86400000 : 0;
  return { root, scanned: { configs: files, logs, ledgerRuns: runs.length, ledgerDays: days }, findings: rank(findings) };
}

function perWeek(seconds: number, days: number): string {
  // Extrapolating from less than a day of data would be a guess.
  if (days < 1) return "";
  return `  (~${fmtDur((seconds / days) * 7)} per week at this rate)`;
}

export function formatReport(r: AuditReport, maxLocations = 5): string {
  const L: string[] = [];
  const s = r.scanned;
  const ledger = s.ledgerRuns > 0 ? `, ledger ${s.ledgerRuns} runs over ${s.ledgerDays.toFixed(1)} days` : ", no ledger";
  L.push(`holy-time-is-money audit: ${r.root}`);
  L.push(`scanned ${s.configs} config/script file${s.configs === 1 ? "" : "s"}, ${s.logs} log${s.logs === 1 ? "" : "s"}${ledger}`);
  const measured = r.findings.filter((f) => f.measured);
  const unmeasured = r.findings.filter((f) => !f.measured);
  let n = 0;
  const show = (f: Finding): void => {
    n++;
    const cost = f.measured
      ? f.seconds !== null
        ? `${fmtDur(f.seconds)}${perWeek(f.seconds, s.ledgerDays)}`
        : f.detail
      : `[${f.severity}] ${f.detail}`;
    L.push("");
    L.push(`${String(n).padStart(2)}. ${f.title}  (${f.rule})`);
    L.push(`    cost: ${cost}`);
    for (const loc of f.locations.slice(0, maxLocations)) L.push(`    - ${loc}`);
    if (f.locations.length > maxLocations) L.push(`    - +${f.locations.length - maxLocations} more (use --json for all)`);
    L.push(`    why:  ${f.why}`);
    L.push(`    fix:  ${f.fix}`);
    L.push(`    read: ${f.doc}`);
  };
  if (measured.length > 0) {
    L.push("");
    L.push("MEASURED: from your ledger and logs, ranked by wall time");
    measured.forEach(show);
  }
  if (unmeasured.length > 0) {
    L.push("");
    L.push("NOT MEASURED: patterns in configuration; where to look, not what you will save");
    unmeasured.forEach(show);
  }
  if (r.findings.length === 0) {
    L.push("");
    L.push("No known waste pattern found. That is not proof there is none: record wall time and look again.");
  }
  if (s.ledgerRuns === 0) {
    L.push("");
    L.push("No wall-time ledger found, so nothing above is ranked by real cost. Start one:");
    L.push("  npx holy-time-is-money time --label <name> -- <your slow command>");
  }
  return L.join("\n");
}

export function oneLine(r: AuditReport): string {
  if (r.findings.length === 0) return "OK audit findings=0";
  const top = r.findings[0]!;
  const measured = r.findings.filter((f) => f.measured).length;
  const where = top.locations[0] ? ` at ${top.locations[0].split("  ")[0]}` : "";
  return `NOT OK audit findings=${r.findings.length} measured=${measured} top=${top.rule}${where}`;
}

export const AUDIT_HELP = `Usage: holy-time-is-money audit [path] [options]

Scan a repository for wall-time waste and rank what is found.

Reads:
  - CI configuration and scripts under [path] (default: current directory):
    GitHub Actions workflows, other CI YAML, shell scripts, Makefiles,
    Dockerfiles, package.json scripts
  - logs given with --logs (cache statistics, time-limit kills)
  - the wall-time ledger, if one exists (written by \`time\`)

Options:
  --logs <path>     a log file or a directory of *.log / *.txt / *.out (repeatable)
  --ledger <file>   default <path>/.htim/ledger.tsv
  --json            full machine-readable report
  --one-line        a single OK / NOT OK line, for agents and scripts
  --fail-on <lvl>   exit 1 if there is a finding at this level: any, high, measured

Findings from the ledger and logs carry a measured cost. Findings from
configuration alone are marked "not measured". Exit code 0 unless --fail-on
matches; 125 for a usage error.`;

export function auditCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--json", "--one-line"], values: ["--logs", "--ledger", "--fail-on"] });
  if (p.positionals.length > 1) throw new UsageError("give at most one path");
  const root = resolve(p.positionals[0] ?? ".");
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new UsageError(`not a directory: ${root}`);
  const failOn = one(p, "--fail-on");
  if (failOn !== undefined && !["any", "high", "measured"].includes(failOn)) throw new UsageError("--fail-on takes any, high or measured");
  const report = audit(root, { logs: p.values.get("--logs"), ledger: one(p, "--ledger") });
  if (p.flags.has("--json")) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else if (p.flags.has("--one-line")) process.stdout.write(oneLine(report) + "\n");
  else process.stdout.write(formatReport(report) + "\n");
  const f = report.findings;
  const fail =
    (failOn === "any" && f.length > 0) ||
    (failOn === "high" && f.some((x) => x.severity === "high")) ||
    (failOn === "measured" && f.some((x) => x.measured));
  return fail ? 1 : 0;
}
