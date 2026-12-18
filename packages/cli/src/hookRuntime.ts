// The hook runtime: the code an agent's hooks run on every tool call, every
// session start and every prompt. It is copied verbatim into a project
// (.claude/hooks/holy-time-is-money.mjs) by `holy-time-is-money hooks install`,
// so it imports node built-ins only. The CLI imports it for the same logic.
//
//   PreToolUse   time every tool call; block a slow foreground shell step and
//                an agent launch whose prompt lacks the handover block
//   PostToolUse  record the step in .htim/steps.tsv; feedback when a step is
//                slow for its own history or held the session too long
//   SessionStart rules + measured top wastes + open speedups, on startup,
//                resume, clear and compact (every new session and successor)
//   UserPromptSubmit  one short line
//
// A hook must never break the agent: any internal error exits 0 and is
// written to .htim/hook-errors.log, which `doctor` reports.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HOOK_VERSION = "0.3.0";
export const HANDOVER_START = "<!-- htim:handover:start -->";
export const HANDOVER_END = "<!-- htim:handover:end -->";
export const HANDOVER_HEADINGS = ["### Rules", "### Measured top wastes", "### Open speedups"];

// ---------------------------------------------------------------- config

export interface HtimConfig {
  /** A label whose measured median is at least this many seconds is slow. */
  slowSeconds: number;
  /** Feedback when a step takes more than factor x its rolling median... */
  factor: number;
  /** ...and at least this long (no feedback for 0.3s vs 0.1s). */
  minFeedbackSeconds: number;
  /** Feedback when a foreground shell step held the session this long. */
  foregroundSeconds: number;
  /** Extra regexes (on the command) treated as slow / always allowed. */
  slow: string[];
  allow: string[];
  /** Commands that start their payload detached and return at once (e.g. "scripts/bg"): matched on the command word, by exact value or path suffix. */
  backgroundWrappers: string[];
  /** Block `claude -p`, `codex exec`, `gemini -p` without the handover block. */
  handoverGate: boolean;
  /** Also require the handover block in Claude Code subagent (Agent/Task) prompts. */
  handoverAgentTool: boolean;
  /** Turn the foreground block off (timing and feedback stay on). */
  block: boolean;
}

export const DEFAULT_CONFIG: HtimConfig = {
  slowSeconds: 60,
  factor: 3,
  minFeedbackSeconds: 120,
  foregroundSeconds: 120,
  slow: [],
  allow: [],
  backgroundWrappers: [],
  handoverGate: true,
  handoverAgentTool: false,
  block: true,
};

export function loadConfig(projectDir: string): HtimConfig {
  const path = join(projectDir, ".htim.json");
  if (!existsSync(path)) return { ...DEFAULT_CONFIG };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<HtimConfig>;
  return { ...DEFAULT_CONFIG, ...raw };
}

// ---------------------------------------------------------------- steps

/** One line of .htim/steps.tsv. */
export interface Step {
  at: number;
  session: string;
  tool: string;
  label: string;
  seconds: number;
  /** fg: foreground shell; bg: started in background; wrapped: under wait-active; tool: any other tool; meta: hook events */
  mode: string;
  /** ok | fail | blocked | start | <session source> */
  status: string;
}

export const STEPS_HEADER = "# time\tsession\ttool\tlabel\tseconds\tmode\tstatus\n";

export function parseSteps(text: string): Step[] {
  const out: Step[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 7) continue;
    const at = Date.parse(f[0]!);
    const seconds = Number(f[4]);
    if (!Number.isFinite(at) || !Number.isFinite(seconds)) continue;
    out.push({ at, session: f[1]!, tool: f[2]!, label: f[3]!, seconds, mode: f[5]!, status: f[6]! });
  }
  return out;
}

export function readSteps(path: string): Step[] {
  try {
    return parseSteps(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

export function appendStep(path: string, s: Step): void {
  mkdirSync(dirname(path), { recursive: true });
  const c = (x: string): string => x.replace(/[\t\n\r]/g, " ");
  const line = `${new Date(s.at).toISOString()}\t${c(s.session)}\t${c(s.tool)}\t${c(s.label)}\t${s.seconds.toFixed(2)}\t${s.mode}\t${c(s.status)}\n`;
  appendFileSync(path, existsSync(path) ? line : STEPS_HEADER + line);
}

export function median(xs: number[]): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Runs that measure how long a label takes: real executions, not background launches or blocks. */
const isMeasured = (s: Step): boolean => (s.mode === "fg" || s.mode === "wrapped" || s.mode === "tool") && (s.status === "ok" || s.status === "fail");

export function history(steps: Step[], label: string, last = 20): number[] {
  return steps.filter((s) => s.label === label && isMeasured(s)).slice(-last).map((s) => s.seconds);
}

export function fmt(sec: number): string {
  if (!Number.isFinite(sec)) return "?";
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) {
    const m = Math.floor(sec / 60);
    const s = Math.round(sec - m * 60);
    return s === 60 ? `${m + 1}m 00s` : `${m}m ${String(s).padStart(2, "0")}s`;
  }
  return `${(sec / 3600).toFixed(1)} h`;
}

// ---------------------------------------------------------------- shell commands

function words(segment: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(segment)) !== null) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

const WRAPPERS = new Set(["sudo", "env", "time", "nice", "ionice", "command", "exec", "npx", "bunx", "pnpx", "stdbuf", "caffeinate", "timeout", "gtimeout"]);

/** Wrapper options that take the next word as their value, and operands before the command (`timeout 600 make`). */
const WRAPPER_ARGS: Record<string, { opts: Set<string>; operands: number }> = {
  timeout: { opts: new Set(["-s", "--signal", "-k", "--kill-after"]), operands: 1 },
  gtimeout: { opts: new Set(["-s", "--signal", "-k", "--kill-after"]), operands: 1 },
  nice: { opts: new Set(["-n", "--adjustment"]), operands: 0 },
  ionice: { opts: new Set(["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"]), operands: 0 },
  sudo: { opts: new Set(["-u", "--user", "-g", "--group", "-C", "--close-from", "-h", "--host", "-p", "--prompt", "-r", "--role", "-t", "--type", "-U", "--other-user", "-D", "--chdir"]), operands: 0 },
  env: { opts: new Set(["-u", "--unset", "-C", "--chdir"]), operands: 0 },
  stdbuf: { opts: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]), operands: 0 },
};
const SETUP = new Set(["cd", "pushd", "popd", "export", "source", ".", "set", "echo", "printf", "true", "mkdir", "unset", "ulimit", "trap"]);

/** Shell keywords in front of a command (`do make`, `then npm test`). */
const LEAD_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "(", "time"]);
/** Lines of shell structure that are not commands themselves. */
const STRUCTURE = new Set(["for", "select", "case", "done", "fi", "esac", "}", ")", "function"]);

/** Drop env assignments and wrappers: `FOO=1 sudo npx jest -w 2` -> [jest, -w, 2]. */
function core(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || LEAD_KEYWORDS.has(t)) i++;
    else if (WRAPPERS.has(t)) {
      const spec = WRAPPER_ARGS[t];
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const o = tokens[i]!;
        i++;
        if (o === "--") break;
        if (spec?.opts.has(o)) i++;
      }
      i += Math.min(spec?.operands ?? 0, Math.max(0, tokens.length - i - 1));
    } else break;
  }
  return tokens.slice(i);
}

/** The command string of `sh|bash|zsh|dash|ksh [-flags] -c '<str>'` (also `-lc`, `-ec`), if `tokens` is one. */
function shellString(tokens: string[]): string | undefined {
  if (tokens.length < 3 || !/^(ba|z|da|k)?sh$/.test(basename(tokens[0]!))) return undefined;
  for (let j = 1; j < tokens.length - 1 && tokens[j]!.startsWith("-"); j++) {
    if (/^-[a-z]*c[a-z]*$/.test(tokens[j]!)) return tokens[j + 1];
  }
  return undefined;
}

/** Every `sh -c '<str>'` string anywhere in a command line, wrappers and compound lines included. */
function nestedShellStrings(command: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s;&|(])(?:\S*\/)?(?:ba|z|da|k)?sh((?:\s+-[A-Za-z]+)*)\s+('([^']*)'|"([^"]*)")/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) if (/\s-[a-z]*c[a-z]*\b/.test(m[1]!)) out.push(m[3] ?? m[4]!);
  return out;
}

/** A fixed `timeout N` / `gtimeout N` around a command anywhere in the line. */
const FIXED_TIMEOUT = /(^|[\s;&|(])g?timeout((?:\s+-(?:s|k|-signal|-kill-after)(?:=|\s+)\S+|\s+-[-\w]+)*)\s+[0-9.]+[smhd]?\s+/g;

export function hasFixedTimeout(command: string): boolean {
  return new RegExp(FIXED_TIMEOUT.source).test(stripHeredocs(command));
}

/** The command line without its fixed timeouts: what to put under wait-active instead. */
export function stripFixedTimeout(command: string): string {
  return command.replace(FIXED_TIMEOUT, "$1").trim();
}

/** Drop here-document bodies: their lines are data, not commands. */
export function stripHeredocs(command: string): string {
  return command.replace(/<<-?[ \t]*(['"]?)([A-Za-z_][\w-]*)\1([^\n]*)\n[^]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, (_m, _q, _tag, rest: string) => rest);
}

/** Split a command line into simple commands at && || ; | and newlines. */
export function segments(command: string): string[] {
  return stripHeredocs(command)
    .split(/&&|\|\||[;\n|]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** The inner command of `... wait-active [opts] -- <cmd>`, if any. */
export function wrappedInner(command: string): string | undefined {
  // `npx holy-time-is-money`, `htim`, or the CLI by path (node_modules/holy-time-is-money/dist/src/cli.js).
  const m = /(?:\b(?:holy-time-is-money|htim)(?:\.m?js)?|holy-time-is-money\/\S*\/cli\.js)\s+wait-active\b[^]*?\s--\s+([^]*)$/.exec(command);
  return m ? m[1]!.trim() : undefined;
}

/** `tail -f`, `-F`, `--follow[=...]` (also inside a short-flag cluster): it waits, unlike a plain read. */
function isTailFollow(t: string[]): boolean {
  if (basename(t[0] ?? "") !== "tail") return false;
  for (const w of t.slice(1)) {
    if (w === "--") break;
    if (/^--follow(=.*)?$/.test(w)) return true;
    if (/^-[A-Za-z]*[fF]/.test(w)) return true;
  }
  return false;
}

function segmentLabel(seg: string): string {
  const t = core(words(seg));
  if (t.length === 0) return "";
  if (isTailFollow(t)) return "tail -f";
  const parts = [basename(t[0]!).replace(/^(\.\/)/, "")];
  for (let i = 1; i < t.length && parts.length < 3; i++) {
    const w = t[i]!;
    if (w === "-m" && t[i + 1]) {
      parts.push(`-m ${t[i + 1]}`);
      break;
    }
    // Subcommands are bare words; a dot or slash means a file or path argument.
    if (!/^[A-Za-z][\w:-]*$/.test(w)) break;
    parts.push(w);
  }
  return parts.join(" ");
}

/** Programs that only read or print: never the step a compound command is about. */
const CHEAP = new Set(["tail", "head", "grep", "egrep", "fgrep", "rg", "cat", "wc", "sed", "awk", "sort", "uniq", "tee", "less", "ls", "pwd", "which", "date", "jq", "cut", "tr", "basename", "dirname", "readlink", "realpath", "test", "[", "stat", "file", "du", "df", "column"]);

/**
 * A stable label for a shell command: program plus subcommand words of each
 * step that does work. `cd app && npm test 2>&1 | tail -5` is "npm test";
 * `npm ci && npm run build` is "npm ci && npm run build", so the time of a
 * compound line is never charged to one of its parts.
 */
export function labelFor(command: string): string {
  const inner = wrappedInner(command);
  if (inner !== undefined) return labelFor(inner);
  const t = core(words(command.trim()));
  const nested = shellString(t);
  if (nested !== undefined) return labelFor(nested);
  const labels: string[] = [];
  let first = "";
  for (const seq of stripHeredocs(command).split(/&&|\|\||[;\n]/)) {
    const head = seq.split("|")[0]!.trim();
    const w = core(words(head));
    if (w.length === 0) continue;
    const l = segmentLabel(head);
    if (STRUCTURE.has(w[0]!)) continue;
    if (!first) first = l;
    if (SETUP.has(w[0]!) || (CHEAP.has(basename(w[0]!)) && l !== "tail -f")) continue;
    if (!labels.includes(l)) labels.push(l);
  }
  const label = labels.length > 0 ? labels.join(" && ") : first;
  return label.length > 0 ? label.slice(0, 120) : "shell";
}

export interface SlowRule {
  kind: string;
  re: RegExp;
}

/** Known-slow steps by default. Measured history overrides these in both directions. */
export const DEFAULT_SLOW: SlowRule[] = [
  { kind: "test suite", re: /^(npm|pnpm|yarn|bun)\s+(run\s+)?test\b/ },
  { kind: "test suite", re: /^(pytest|jest|vitest|mocha|rspec|phpunit|tox|nox|ctest|playwright\s+test|cypress\s+run)\b/ },
  { kind: "test suite", re: /^python3?\s+-m\s+(pytest|unittest)\b/ },
  { kind: "test suite", re: /^(cargo|go|swift|dotnet|mix|deno|flutter|dart)\s+test\b/ },
  { kind: "test suite", re: /^xcodebuild\b.*\btest\b/ },
  { kind: "build", re: /^(npm|pnpm|yarn|bun)\s+(run\s+)?build\b/ },
  { kind: "build", re: /^(cargo|go|swift|dotnet)\s+build\b/ },
  { kind: "build", re: /^(\.\/)?(gradlew|gradle|mvn|mvnw)\b/ },
  { kind: "build", re: /^xcodebuild\b/ },
  { kind: "build", re: /^docker\s+(build|buildx\s+build|compose\s+build)\b/ },
  { kind: "build", re: /^(bazel|bazelisk)\s+(build|test)\b/ },
  { kind: "build", re: /^(flutter\s+build|eas\s+build|expo\s+run)\b/ },
  { kind: "build", re: /^make\b/ },
  { kind: "clone", re: /^git\s+clone\b/ },
  { kind: "clone", re: /^gh\s+repo\s+clone\b/ },
  { kind: "worktree", re: /^git\s+worktree\s+add\b/ },
  { kind: "deploy", re: /^(kubectl\s+(apply|rollout)|helm\s+(install|upgrade)|terraform\s+apply|pulumi\s+up|cdk\s+deploy)\b/ },
  { kind: "deploy", re: /^(fly|flyctl|netlify|wrangler|firebase|serverless|sls)\s+deploy\b/ },
  { kind: "deploy", re: /^(vercel|fastlane|ansible-playbook)\b/ },
  { kind: "deploy", re: /^docker\s+push\b/ },
];

/** Which default rule a command hits, checked per simple command. */
export function defaultSlowKind(command: string, cfg: HtimConfig): string | undefined {
  for (const seg of segments(command)) {
    const norm = core(words(seg)).join(" ").replace(/^\.\//, "");
    for (const r of DEFAULT_SLOW) if (r.re.test(norm)) return r.kind;
  }
  for (const inner of nestedShellStrings(stripHeredocs(command))) {
    const k = defaultSlowKind(inner, { ...cfg, slow: [] });
    if (k !== undefined) return k;
  }
  for (const p of cfg.slow) if (new RegExp(p).test(command)) return "configured slow";
  return undefined;
}

/** Started detached from the session: the session does not wait for it. */
function isWrapperSegment(seg: string, wrappers: string[]): boolean {
  const w = core(words(seg))[0];
  if (w === undefined) return false;
  const word = w.replace(/^\.\//, "");
  return wrappers.some((e) => {
    const x = e.replace(/^\.\//, "");
    return word === x || word.endsWith("/" + x);
  });
}

export function isBackground(command: string, input: Record<string, unknown>, cfg?: Pick<HtimConfig, "backgroundWrappers">): boolean {
  if (input["run_in_background"] === true || input["is_background"] === true) return true;
  const c = command.trim();
  const wr = cfg?.backgroundWrappers ?? [];
  if (wr.length > 0) {
    const segs = segments(command);
    const wrapped = segs.filter((sg) => isWrapperSegment(sg, wr));
    // A wrapper returns at once; any other slow step chained next to it is still foreground.
    if (wrapped.length > 0 && defaultSlowKind(segs.filter((sg) => !wrapped.includes(sg)).join(" ; "), { ...DEFAULT_CONFIG, slow: [] }) === undefined) return true;
  }
  if (/(^|[^&])&\s*(disown\s*)?$/.test(c)) return true;
  if (/(^|[;&|]\s*)(nohup|setsid|systemd-run|disown)\b/.test(c)) return true;
  if (/\b(tmux\s+new(-session)?\s+[^;|&]*-d|screen\s+-d?m)/.test(c)) return true;
  return false;
}

export const isWrapped = (command: string): boolean => wrappedInner(command) !== undefined;

const AGENT_LAUNCH = /(^|[\s;&|(])(claude\s+[^;&|]*(-p|--print)\b|codex\s+exec\b|gemini\s+[^;&|]*(-p|--prompt)\b)/;

export function isAgentLaunch(command: string): boolean {
  return AGENT_LAUNCH.test(stripHeredocs(command));
}

// ---------------------------------------------------------------- decisions

export interface Decision {
  allow: boolean;
  label: string;
  mode: "fg" | "bg" | "wrapped";
  message?: string;
}

function suggestLimit(medianSec: number): string {
  const s = Number.isFinite(medianSec) ? Math.max(600, medianSec * 3) : 1800;
  return `${Math.ceil(s / 60)}m`;
}

function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** How to put a command line under wait-active: compound lines go through sh -c. */
export function wrapCommand(command: string, limit: string): string {
  const c = command.trim();
  const simple = segments(c).length === 1 && !/[<>`$(){}*?~&'"\\]/.test(c) && !/^[A-Za-z_]\w*=/.test(c);
  return `npx holy-time-is-money wait-active --limit ${limit} --summary -- ${simple ? c : `sh -c ${shellQuote(c)}`}`;
}

/** `$VAR` and `${VAR}` from the hook's environment (the agent's), `~` as HOME. */
function expandVars(s: string): string {
  return s
    .replace(/^~(?=\/|$)/, process.env["HOME"] ?? "~")
    .replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (m, a?: string, b?: string) => process.env[(a ?? b)!] ?? m);
}

/**
 * Files a command line points at (arguments, `< file`, `$(cat file)`),
 * relative to cwd and to every `cd <dir>` in the line.
 */
export function referencedFiles(command: string, cwd: string): string[] {
  const bases = [cwd];
  for (const seg of segments(command)) {
    const w = words(seg);
    if (w[0] === "cd" && w[1]) bases.push(resolve(bases[bases.length - 1]!, expandVars(w[1])));
  }
  const cands = new Set<string>();
  const raw = expandVars(command.replace(/\$\(\s*cat\s+/g, " ")).replace(/[()<>`"';|&]/g, " ");
  for (const w of raw.split(/\s+/)) {
    const v = w.replace(/^@/, "").replace(/^--?[\w-]+=/, "");
    if (v.length > 0 && v.length < 512 && /[\w.]/.test(v)) cands.add(v);
  }
  const found = new Set<string>();
  for (const c of cands) {
    for (const base of isAbsolute(c) ? [""] : bases) {
      const p = isAbsolute(c) ? c : resolve(base, c);
      try {
        if (statSync(p).isFile()) found.add(p);
      } catch {
        /* not a file */
      }
    }
  }
  return [...found];
}

export function hasHandoverBlock(text: string): boolean {
  return verifyHandoverText(text).ok;
}

export function verifyHandoverText(text: string): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const a = text.indexOf(HANDOVER_START);
  const b = text.indexOf(HANDOVER_END);
  if (a < 0) missing.push(HANDOVER_START);
  if (b < 0) missing.push(HANDOVER_END);
  if (a >= 0 && b >= 0 && b < a) missing.push("end marker after start marker");
  const inner = a >= 0 && b > a ? text.slice(a, b) : "";
  for (const h of HANDOVER_HEADINGS) if (!inner.includes(h)) missing.push(h);
  if (inner.length > 0 && !/^- \S/m.test(inner)) missing.push("at least one rule line");
  return { ok: missing.length === 0, missing };
}

const HANDOVER_FIX = `Put the wall-time block into the successor's prompt. Generate it with
  npx holy-time-is-money handover            (prints the block)
  npx holy-time-is-money handover >> brief.md  (append to a prompt file)
and pass the prompt (or the file) that contains it. Check a prompt file with
  npx holy-time-is-money verify-handover brief.md`;

/** PreToolUse policy for one shell command. */
export function decideShell(command: string, input: Record<string, unknown>, steps: Step[], cfg: HtimConfig, cwd: string): Decision {
  const label = labelFor(command);
  const bg = isBackground(command, input, cfg);
  const wrapped = isWrapped(command);
  const mode = bg ? "bg" : wrapped ? "wrapped" : "fg";

  if (cfg.handoverGate && isAgentLaunch(command)) {
    const inline = hasHandoverBlock(command) || /\b(holy-time-is-money|htim)\s+handover\b/.test(command);
    const viaFile = !inline && referencedFiles(command, cwd).some((f) => {
      try {
        return hasHandoverBlock(readFileSync(f, "utf8"));
      } catch {
        return false;
      }
    });
    if (!inline && !viaFile) {
      return {
        allow: false,
        label,
        mode,
        message: `holy-time-is-money: blocked an agent launch without the handover block.\nA successor session that does not get the wall-time rules and the measured wastes starts from zero and repeats them.\n${HANDOVER_FIX}`,
      };
    }
  }

  if (!cfg.block || mode !== "fg") return { allow: true, label, mode };
  for (const p of cfg.allow) if (new RegExp(p).test(command)) return { allow: true, label, mode };

  const h = history(steps, label);
  const med = median(h);
  const kind = defaultSlowKind(command, cfg);
  let why: string | undefined;
  if (h.length >= 1 && med >= cfg.slowSeconds) why = `measured median ${fmt(med)} over ${h.length} run${h.length === 1 ? "" : "s"} in .htim/steps.tsv`;
  else if (kind !== undefined && !(h.length >= 3 && med < cfg.slowSeconds)) why = `on the default slow list (${kind}); no fast measured runs yet`;
  if (why === undefined) return { allow: true, label, mode };

  const timed = hasFixedTimeout(command);
  const inner = timed ? stripFixedTimeout(command) : command.trim();
  const head = timed
    ? `holy-time-is-money: blocked a slow step under a fixed timeout: "${label}" (${why}).
A fixed timeout kills the step at N seconds whether it is still working or not, and until then it holds this whole session in the foreground. Drop the timeout and rerun it one of these ways:`
    : `holy-time-is-money: blocked a slow step in the foreground: "${label}" (${why}).
A foreground run holds this whole session until the step ends, and a fixed timeout around it kills work that is still going. Rerun it one of these ways:`;
  return {
    allow: false,
    label,
    mode,
    message: `${head}
  1. the same command with run_in_background: true (Claude Code Bash) or is_background (Gemini), then read its result file when it ends;
  2. ${inner.length > 400 ? `npx holy-time-is-money wait-active --limit ${suggestLimit(med)} --summary -- sh -c '<the same command>'` : wrapCommand(inner, suggestLimit(med))}
     (keeps going while it works, stops it when idle or at the hard cap, one result line).
Three measured runs under ${fmt(cfg.slowSeconds)} (for example under wait-active) and this label is allowed in the foreground again. Project exceptions: "allow" in .htim.json.`,
  };
}

/** PreToolUse policy for a subagent (Agent / Task tool) prompt. */
export function decideAgentTool(input: Record<string, unknown>, cfg: HtimConfig): Decision {
  const prompt = typeof input["prompt"] === "string" ? (input["prompt"] as string) : "";
  if (!cfg.handoverAgentTool || hasHandoverBlock(prompt)) return { allow: true, label: "Agent", mode: "fg" };
  return { allow: false, label: "Agent", mode: "fg", message: `holy-time-is-money: blocked a subagent prompt without the handover block (handoverAgentTool is on in .htim.json).\n${HANDOVER_FIX}` };
}

export interface Feedback {
  message: string;
  speedup: string;
}

/** PostToolUse: is this step worth telling the agent about? */
export function feedbackFor(label: string, mode: string, seconds: number, prior: number[], cfg: HtimConfig): Feedback | undefined {
  if (mode !== "fg" && mode !== "wrapped") return undefined;
  if (seconds < Math.max(cfg.minFeedbackSeconds, cfg.foregroundSeconds)) return undefined;
  const med = median(prior);
  if (prior.length >= 3 && seconds >= cfg.minFeedbackSeconds && seconds > cfg.factor * med) {
    return {
      message: `holy-time-is-money: "${label}" took ${fmt(seconds)}, ${(seconds / med).toFixed(1)}x its median ${fmt(med)} over ${prior.length} runs. Before running it again, find what changed: a cache that missed (look for hits=/misses=), a full rebuild where an incremental one would do, a whole suite where one test would do, or a lock/queue wait. Fix it or report it as SPEEDUP: ${label} ${fmt(seconds)} -> <fix>.`,
      speedup: "find what changed, fix, record before/after",
    };
  }
  if (mode === "fg" && seconds >= cfg.foregroundSeconds) {
    return {
      message: `holy-time-is-money: "${label}" held this session in the foreground for ${fmt(seconds)}. Run it in the background (run_in_background: true) or under \`npx holy-time-is-money wait-active --limit <dur> --summary -- <cmd>\`; from now on the PreToolUse hook blocks it in the foreground.`,
      speedup: "background or wait-active; then make it faster",
    };
  }
  return undefined;
}

// ---------------------------------------------------------------- wastes, speedups, rules

export interface Waste {
  label: string;
  runs: number;
  total: number;
  median: number;
  foreground: number;
  blocked: number;
}

/** Labels ranked by wall time spent on them (excluding `excludeSession`), last `days` days. */
export function topWastes(steps: Step[], opts: { excludeSession?: string; days?: number; limit?: number; now?: number } = {}): Waste[] {
  const since = (opts.now ?? Date.now()) - (opts.days ?? 14) * 86400_000;
  const by = new Map<string, { xs: number[]; fg: number; blocked: number }>();
  for (const s of steps) {
    if (s.at < since || (opts.excludeSession && s.session === opts.excludeSession)) continue;
    const e = by.get(s.label) ?? { xs: [], fg: 0, blocked: 0 };
    if (s.status === "blocked") e.blocked++;
    else if (isMeasured(s) && s.seconds >= 5) {
      e.xs.push(s.seconds);
      if (s.mode === "fg") e.fg++;
    } else continue;
    by.set(s.label, e);
  }
  const out: Waste[] = [];
  for (const [label, e] of by) {
    const total = e.xs.reduce((a, b) => a + b, 0);
    if (total === 0 && e.blocked === 0) continue;
    out.push({ label, runs: e.xs.length, total, median: median(e.xs), foreground: e.fg, blocked: e.blocked });
  }
  return out.sort((a, b) => b.total - a.total || b.blocked - a.blocked).slice(0, opts.limit ?? 3);
}

export function fmtWaste(w: Waste, i: number): string {
  const parts = [w.runs > 0 ? `${i + 1}. ${w.label}: ${w.runs} run${w.runs === 1 ? "" : "s"}, ${fmt(w.total)} total, median ${fmt(w.median)}` : `${i + 1}. ${w.label}: no measured run yet`];
  if (w.foreground > 0) parts.push(`${w.foreground} in the foreground (run in background / wait-active)`);
  if (w.blocked > 0) parts.push(`${w.blocked} blocked`);
  return parts.join(", ");
}

export interface Speedup {
  id: number;
  at: number;
  status: string;
  text: string;
}

export function readSpeedups(path: string): Speedup[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const out: Speedup[] = [];
  for (const line of text.split("\n")) {
    if (line.length === 0 || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 4) continue;
    out.push({ id: Number(f[0]), at: Date.parse(f[1]!), status: f[2]!, text: f.slice(3).join(" ") });
  }
  // Later lines for the same id (status changes) win.
  const by = new Map<number, Speedup>();
  for (const s of out) by.set(s.id, { ...(by.get(s.id) ?? s), status: s.status, text: s.text || (by.get(s.id)?.text ?? "") });
  return [...by.values()].sort((a, b) => a.id - b.id);
}

export function addSpeedup(path: string, text: string, now = Date.now()): Speedup {
  const all = readSpeedups(path);
  const clean = text.replace(/[\t\n\r]+/g, " ").trim();
  const dup = all.find((s) => s.status === "open" && s.text === clean);
  if (dup) return dup;
  const id = all.reduce((m, s) => Math.max(m, s.id), 0) + 1;
  mkdirSync(dirname(path), { recursive: true });
  const line = `${id}\t${new Date(now).toISOString()}\topen\t${clean}\n`;
  appendFileSync(path, existsSync(path) ? line : "# id\ttime\tstatus\ttext\n" + line);
  return { id, at: now, status: "open", text: clean };
}

export function closeSpeedup(path: string, id: number, note = "", now = Date.now()): boolean {
  const s = readSpeedups(path).find((x) => x.id === id);
  if (!s) return false;
  appendFileSync(path, `${id}\t${new Date(now).toISOString()}\tdone\t${s.text}${note ? ` [done: ${note.replace(/[\t\n\r]+/g, " ")}]` : ""}\n`);
  return true;
}

// Auto entries: one per label, with a counter and the cost of the day.
const AUTO_PREFIX = "[auto] ";
const LEGACY_AUTO = /-> (find what changed, fix, record before\/after|background or wait-active; then make it faster)$/;
export const AUTO_DAILY_SECONDS = 30 * 60;

export const isAutoSpeedup = (s: Speedup): boolean => s.text.startsWith(AUTO_PREFIX) || LEGACY_AUTO.test(s.text.replace(/ \[done: [^\]]*\]$/, ""));
export const speedupCost = (s: Speedup): number => Number(/cost=(\d+)s/.exec(s.text)?.[1] ?? 0);

/** Create or update the one open auto entry of `label`, only when its cost today reaches 30 minutes. */
export function upsertAutoSpeedup(path: string, label: string, steps: Step[], current: number, fix: string, cfg: HtimConfig, now = Date.now()): Speedup | undefined {
  const since = now - 86400_000;
  const slow = steps.filter((x) => x.label === label && x.at >= since && isMeasured(x) && x.seconds >= cfg.minFeedbackSeconds && x.mode !== "bg").map((x) => x.seconds);
  slow.push(current);
  const total = slow.reduce((a, b) => a + b, 0);
  if (total < AUTO_DAILY_SECONDS) return undefined;
  const text = `${AUTO_PREFIX}${label}: ${slow.length}x slow, cost=${Math.round(total)}s (${fmt(total)}) today -> ${fix}`.replace(/[\t\n\r]+/g, " ");
  const all = readSpeedups(path);
  const have = all.find((x) => x.status === "open" && x.text.startsWith(`${AUTO_PREFIX}${label}: `));
  mkdirSync(dirname(path), { recursive: true });
  if (have) {
    appendFileSync(path, `${have.id}\t${new Date(now).toISOString()}\topen\t${text}\n`);
    return { ...have, text };
  }
  return addSpeedup(path, text, now);
}

const BULK_NOTE = " [done: bulk-close auto]";

/** Close (status change only, rows stay) every open auto entry. Returns how many. */
export function bulkCloseAuto(path: string, now = Date.now()): number {
  const open = readSpeedups(path).filter((x) => x.status === "open" && isAutoSpeedup(x));
  if (open.length === 0) return 0;
  const at = new Date(now).toISOString();
  appendFileSync(path, open.map((x) => `${x.id}\t${at}\tdone\t${x.text}${BULK_NOTE}\n`).join(""));
  return open.length;
}

/** Undo bulkCloseAuto: reopen the auto entries it closed. */
export function reopenAuto(path: string, now = Date.now()): number {
  const done = readSpeedups(path).filter((x) => x.status === "done" && x.text.endsWith(BULK_NOTE));
  if (done.length === 0) return 0;
  const at = new Date(now).toISOString();
  appendFileSync(path, done.map((x) => `${x.id}\t${at}\topen\t${x.text.slice(0, -BULK_NOTE.length)}\n`).join(""));
  return done.length;
}

/** What to show: manual open entries first (newest first), then auto entries by cost. */
export function rankedOpen(path: string): { manual: Speedup[]; auto: Speedup[]; shown: Speedup[] } {
  const open = readSpeedups(path).filter((x) => x.status === "open");
  const manual = open.filter((x) => !isAutoSpeedup(x)).reverse();
  const auto = open.filter(isAutoSpeedup).sort((a, b) => speedupCost(b) - speedupCost(a) || b.id - a.id);
  return { manual, auto, shown: [...manual, ...auto] };
}

/** The idle-resources rule: in the session-start rules and the handover block. */
export const IDLE_RULE = "Every resource is used unless not needed; not needed requires `htim idle reason`.";

export const RULES = [
  "Slow steps (builds, test suites, clones, worktree add, deploys, anything measured slow) never run in the foreground: run_in_background, or `npx holy-time-is-money wait-active --limit <dur> --summary -- <cmd>`. A hook blocks them otherwise.",
  "Before rerunning anything long, say what changed since its last result. Nothing changed: reuse the result.",
  "One failing test first, with the single-test filter, until green. Then the full suite once.",
  "No fixed timeouts and no blind sleeps around long work; wait on the process or a state file (`wait-file`).",
  "Logs go to files; read the exit code and the last lines, not the whole log.",
  "A step that is still running is not a failure: keep waiting while it is active, report its real result.",
  "Report a slow loop as `SPEEDUP: <where> <cost now> -> <fix>`; record it with `npx holy-time-is-money speedup add \"...\"`.",
  "Every handover prompt carries the block from `npx holy-time-is-money handover`; agent launches without it are blocked.",
  IDLE_RULE,
];

export interface Paths {
  project: string;
  steps: string;
  speedups: string;
  runDir: string;
  errors: string;
}

export function pathsFor(project: string): Paths {
  const steps = process.env["HTIM_STEPS"] ?? join(project, ".htim", "steps.tsv");
  return {
    project,
    steps,
    speedups: process.env["HTIM_SPEEDUPS"] ?? join(project, ".htim", "speedups.tsv"),
    runDir: join(dirname(steps), "run"),
    errors: join(dirname(steps), "hook-errors.log"),
  };
}

/** The session-start block: 5 lines (rules, idle, top wastes, speedups). */
export function sessionBlock(p: Paths, excludeSession?: string): string {
  const wastes = topWastes(readSteps(p.steps), { excludeSession });
  const r = rankedOpen(p.speedups);
  const lines = [
    "## Wall time (htim hooks): slow steps (build, tests, clone, deploy) go in the background or `htim wait-active --limit <dur> --summary -- <cmd>`; a hook blocks them in the foreground. Nothing changed = reuse the result; one failing test first; no fixed timeouts or blind sleeps; logs to files.",
    `Report slow loops with \`htim speedup add "<where> <cost> -> <fix>"\`; handovers carry \`htim handover\`. ${IDLE_RULE}`,
    `Top wastes (14 d, earlier sessions): ${wastes.length === 0 ? "none measured yet" : wastes.map((w, i) => fmtWaste(w, i)).join("; ")}`,
    `Open speedups: ${r.manual.length} manual, ${r.auto.length} auto (htim speedup list).`,
  ];
  const top = r.shown.slice(0, 3).map((s) => `#${s.id} ${clip(s.text, 100)}`);
  if (top.length > 0) lines.push(`Top: ${top.join(" | ")}`);
  return lines.join("\n");
}

/** Short rules for the handover block (full list: RULES, shown at session start). */
export const HANDOVER_RULES = [
  "Slow steps (build, tests, clone, deploy) never run in the foreground: run_in_background or `htim wait-active --limit <dur> --summary -- <cmd>`; a hook blocks them.",
  "Nothing changed since the last result: reuse it. One failing test first (filter), then the full suite once.",
  "No fixed timeouts or blind sleeps: wait on the process or `wait-file`. A running step is not a failure.",
  "Logs to files; read exit code and last lines. Report slow loops as `SPEEDUP: <where> <cost> -> <fix>`.",
  "Every handover prompt carries the block from `htim handover`.",
];

const clip = (t: string, n: number): string => (t.length > n ? t.slice(0, n - 1) + "…" : t);

/**
 * The block a handover prompt must contain (compact, about 1.5 KB: top 3 wastes, open speedups count + top 3,
 * idle resources). `idle`: the lines on unexplained idle since the last handover (computed by the CLI).
 */
export function handoverBlock(p: Paths, idle: string[] = []): string {
  const wastes = topWastes(readSteps(p.steps), { days: 14 }).slice(0, 3);
  const r = rankedOpen(p.speedups);
  const open = r.shown;
  const lines = [
    HANDOVER_START,
    "## Wall time: carried over (holy-time-is-money)",
    "",
    "### Rules",
    ...HANDOVER_RULES.map((r) => `- ${r}`),
    "",
    "### Measured top wastes",
    ...(wastes.length === 0 ? ["- none measured yet"] : wastes.map((w, i) => clip(fmtWaste(w, i), 110))),
    "",
    "### Open speedups",
    ...(open.length === 0 ? ["- none open"] : [`- ${r.manual.length} open manual (htim speedup list); top 10 by cost:`, ...open.slice(0, 10).map((s) => `- #${s.id} ${clip(s.text, 90)}`)]),
    "",
    "### Idle resources",
    `- ${IDLE_RULE}`,
    ...idle.map((l) => clip(l, 110)),
    HANDOVER_END,
  ];
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------- the hook entry

export type HookEvent = "pre" | "post" | "post-failure" | "session-start" | "prompt";

export function normalizeEvent(name: string | undefined): HookEvent | undefined {
  switch ((name ?? "").toLowerCase().replace(/[-_]/g, "")) {
    case "pretooluse":
    case "beforetool":
    case "pre":
      return "pre";
    case "posttooluse":
    case "aftertool":
    case "post":
      return "post";
    case "posttoolusefailure":
    case "postfailure":
      return "post-failure";
    case "sessionstart":
      return "session-start";
    case "userpromptsubmit":
    case "beforeagent":
    case "prompt":
      return "prompt";
    default:
      return undefined;
  }
}

export interface HookResult {
  code: number;
  stdout: string;
  stderr: string;
}

const SHELL_TOOLS = new Set(["Bash", "run_shell_command", "shell", "exec_command"]);

function projectDir(input: Record<string, unknown>): string {
  return process.env["CLAUDE_PROJECT_DIR"] ?? process.env["GEMINI_PROJECT_DIR"] ?? (typeof input["cwd"] === "string" ? (input["cwd"] as string) : process.cwd());
}

function eventName(ev: HookEvent, input: Record<string, unknown>): string {
  if (typeof input["hook_event_name"] === "string") return input["hook_event_name"] as string;
  return { pre: "PreToolUse", post: "PostToolUse", "post-failure": "PostToolUseFailure", "session-start": "SessionStart", prompt: "UserPromptSubmit" }[ev];
}

function context(ev: HookEvent, input: Record<string, unknown>, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: eventName(ev, input), additionalContext: text } });
}

function startFile(p: Paths, id: string): string {
  return join(p.runDir, id.replace(/[^\w.-]/g, "_"));
}

/** Run one hook event. Pure apart from the files under .htim/. */
export function runHook(ev: HookEvent, input: Record<string, unknown>, now = Date.now()): HookResult {
  const p = pathsFor(projectDir(input));
  const cfg = loadConfig(p.project);
  const session = typeof input["session_id"] === "string" ? (input["session_id"] as string) : "-";
  const tool = typeof input["tool_name"] === "string" ? (input["tool_name"] as string) : "-";
  const ti = (input["tool_input"] ?? {}) as Record<string, unknown>;
  const toolUseId = typeof input["tool_use_id"] === "string" ? (input["tool_use_id"] as string) : "";
  const command = typeof ti["command"] === "string" ? (ti["command"] as string) : "";
  const cwd = typeof input["cwd"] === "string" ? (input["cwd"] as string) : p.project;
  const ok: HookResult = { code: 0, stdout: "", stderr: "" };

  if (ev === "pre") {
    let d: Decision | undefined;
    if (SHELL_TOOLS.has(tool) && command) d = decideShell(command, ti, readSteps(p.steps), cfg, cwd);
    else if (tool === "Agent" || tool === "Task") d = decideAgentTool(ti, cfg);
    if (d && !d.allow) {
      appendStep(p.steps, { at: now, session, tool, label: d.label, seconds: 0, mode: d.mode, status: "blocked" });
      return { code: 2, stdout: "", stderr: d.message ?? "blocked" };
    }
    if (toolUseId) {
      mkdirSync(p.runDir, { recursive: true });
      writeFileSync(startFile(p, toolUseId), String(now));
    }
    return ok;
  }

  if (ev === "post" || ev === "post-failure") {
    let seconds: number | undefined;
    if (typeof input["duration_ms"] === "number") seconds = (input["duration_ms"] as number) / 1000;
    if (toolUseId) {
      const f = startFile(p, toolUseId);
      try {
        if (seconds === undefined) seconds = (now - Number(readFileSync(f, "utf8"))) / 1000;
        unlinkSync(f);
      } catch {
        /* no start file */
      }
    }
    if (seconds === undefined || !Number.isFinite(seconds)) return ok;
    const isShell = SHELL_TOOLS.has(tool) && command.length > 0;
    const label = isShell ? labelFor(command) : tool;
    const mode = isShell ? (isBackground(command, ti, cfg) ? "bg" : isWrapped(command) ? "wrapped" : "fg") : "tool";
    const steps = readSteps(p.steps);
    const prior = history(steps, label);
    appendStep(p.steps, { at: now, session, tool, label, seconds, mode, status: ev === "post" ? "ok" : "fail" });
    const allowed = isShell && cfg.allow.some((a) => new RegExp(a).test(command));
    const fb = feedbackFor(label, allowed && mode === "fg" ? "allowed" : mode, seconds, prior, cfg);
    if (!fb) return ok;
    upsertAutoSpeedup(p.speedups, label, steps, seconds, fb.speedup, cfg, now);
    const evName = eventName(ev, input);
    return { code: 0, stdout: JSON.stringify({ decision: "block", reason: fb.message, hookSpecificOutput: { hookEventName: evName, additionalContext: fb.message } }), stderr: "" };
  }

  if (ev === "session-start") {
    // Start files older than a day belong to calls that never finished.
    try {
      for (const f of readdirSync(p.runDir)) {
        const full = join(p.runDir, f);
        if (now - statSync(full).mtimeMs > 86400_000) unlinkSync(full);
      }
    } catch {
      /* no run dir */
    }
    const source = typeof input["source"] === "string" ? (input["source"] as string) : "startup";
    const block = sessionBlock(p, session);
    appendStep(p.steps, { at: now, session, tool: "-", label: "session-start", seconds: 0, mode: "meta", status: source });
    return { code: 0, stdout: context(ev, input, block), stderr: "" };
  }

  // prompt: one line, once per session id.
  const mark = startFile(p, `prompt-${session}`);
  if (existsSync(mark)) return ok;
  try {
    mkdirSync(p.runDir, { recursive: true });
    writeFileSync(mark, String(now));
  } catch {
    /* no marker: the line repeats, harmless */
  }
  const w = topWastes(readSteps(p.steps), { limit: 1 })[0];
  const line = `[holy-time-is-money] slow steps run in background or under wait-active (foreground is blocked); handover prompts carry \`npx holy-time-is-money handover\`.${w ? ` Top waste: ${w.label} ${fmt(w.total)}.` : ""}`;
  return { code: 0, stdout: context(ev, input, line), stderr: "" };
}

export function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/** Entry used by the copied hook script and by `holy-time-is-money hook <event>`. */
export function hookMain(argv: string[], stdin: string): HookResult {
  let input: Record<string, unknown> = {};
  try {
    input = stdin.trim().length > 0 ? (JSON.parse(stdin) as Record<string, unknown>) : {};
  } catch {
    input = {};
  }
  const ev = normalizeEvent(argv[0]) ?? normalizeEvent(typeof input["hook_event_name"] === "string" ? (input["hook_event_name"] as string) : undefined);
  if (!ev) return { code: 0, stdout: "", stderr: "" };
  try {
    return runHook(ev, input);
  } catch (e) {
    try {
      const p = pathsFor(projectDir(input));
      mkdirSync(dirname(p.errors), { recursive: true });
      appendFileSync(p.errors, `${new Date().toISOString()}\t${ev}\t${e instanceof Error ? e.message : String(e)}\n`);
    } catch {
      /* nothing more to do */
    }
    return { code: 0, stdout: "", stderr: "" };
  }
}

function isMain(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const r = hookMain(process.argv.slice(2), readStdin());
  if (r.stdout) process.stdout.write(r.stdout + "\n");
  if (r.stderr) process.stderr.write(r.stderr + "\n");
  process.exitCode = r.code;
}
