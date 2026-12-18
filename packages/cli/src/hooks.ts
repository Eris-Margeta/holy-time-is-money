// Enforcement: install the hooks into an agent's config, check that they are
// on (doctor), and the handover gate (handover, verify-handover).
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addSpeedup,
  bulkCloseAuto,
  rankedOpen,
  reopenAuto,
  appendStep,
  closeSpeedup,
  decideShell,
  handoverBlock,
  HOOK_VERSION,
  hookMain,
  isBackground,
  isWrapped,
  labelFor,
  loadConfig,
  pathsFor,
  readSpeedups,
  readStdin,
  readSteps,
  verifyHandoverText,
} from "./hookRuntime.js";
import { handoverIdleLines, markHandover } from "./idle.js";
import { fmtDur, one, parseArgs, parseDuration, UsageError } from "./util.js";

export const SCRIPT_NAME = "holy-time-is-money.mjs";
const MARK = SCRIPT_NAME;

export type Agent = "claude" | "gemini";
export type Scope = "project" | "local" | "user";

interface EventSpec {
  event: string;
  arg: string;
  matcher?: string;
  required: boolean;
}

export const EVENTS: Record<Agent, EventSpec[]> = {
  claude: [
    { event: "PreToolUse", arg: "pre-tool-use", matcher: "*", required: true },
    { event: "PostToolUse", arg: "post-tool-use", matcher: "*", required: true },
    { event: "PostToolUseFailure", arg: "post-tool-use-failure", matcher: "*", required: false },
    { event: "SessionStart", arg: "session-start", matcher: "startup|resume|clear|compact", required: true },
    { event: "UserPromptSubmit", arg: "user-prompt-submit", required: true },
  ],
  gemini: [
    { event: "BeforeTool", arg: "pre-tool-use", matcher: ".*", required: true },
    { event: "AfterTool", arg: "post-tool-use", matcher: ".*", required: true },
    { event: "SessionStart", arg: "session-start", required: true },
    { event: "BeforeAgent", arg: "user-prompt-submit", required: true },
  ],
};

export interface Target {
  agent: Agent;
  scope: Scope;
  settings: string;
  script: string;
  /** How the settings refer to the script. */
  scriptRef: string;
}

export function target(dir: string, agent: Agent, scope: Scope, home = homedir()): Target {
  const cfgDir = agent === "claude" ? ".claude" : ".gemini";
  const envVar = agent === "claude" ? "CLAUDE_PROJECT_DIR" : "GEMINI_PROJECT_DIR";
  if (scope === "user") {
    const script = join(home, cfgDir, "hooks", SCRIPT_NAME);
    return { agent, scope, settings: join(home, cfgDir, "settings.json"), script, scriptRef: JSON.stringify(script) };
  }
  const settings = join(dir, cfgDir, scope === "local" ? "settings.local.json" : "settings.json");
  return { agent, scope, settings, script: join(dir, cfgDir, "hooks", SCRIPT_NAME), scriptRef: `"$${envVar}/${cfgDir}/hooks/${SCRIPT_NAME}"` };
}

interface HookCmd {
  type: string;
  command?: string;
  timeout?: number;
  [k: string]: unknown;
}
interface Group {
  matcher?: string;
  hooks?: HookCmd[];
  [k: string]: unknown;
}
type Settings = { hooks?: Record<string, Group[]>; disableAllHooks?: boolean; [k: string]: unknown };

const ours = (h: HookCmd): boolean => typeof h.command === "string" && h.command.includes(MARK);

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8");
  if (text.trim().length === 0) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    return v as Settings;
  } catch (e) {
    throw new UsageError(`${path} is not valid JSON (${e instanceof Error ? e.message : String(e)}); fix it first, nothing was changed`);
  }
}

/** Remove our hook commands; drop groups that end up empty. Other hooks are kept as they are. */
export function stripOurs(s: Settings): Settings {
  if (!s.hooks) return s;
  const hooks: Record<string, Group[]> = {};
  for (const [ev, groups] of Object.entries(s.hooks)) {
    const kept: Group[] = [];
    for (const g of groups ?? []) {
      const hs = (g.hooks ?? []).filter((h) => !ours(h));
      if (hs.length === (g.hooks ?? []).length) kept.push(g);
      else if (hs.length > 0) kept.push({ ...g, hooks: hs });
    }
    if (kept.length > 0) hooks[ev] = kept;
  }
  const { hooks: _drop, ...rest } = s;
  void _drop;
  return Object.keys(hooks).length === 0 ? rest : { ...rest, hooks };
}

/** Merge our hooks into existing settings. Idempotent; never touches other hooks or keys. */
export function mergeHooks(s: Settings, t: Target): Settings {
  const base = stripOurs(s);
  const hooks: Record<string, Group[]> = { ...(base.hooks ?? {}) };
  for (const e of EVENTS[t.agent]) {
    const group: Group = {};
    if (e.matcher !== undefined) group.matcher = e.matcher;
    group.hooks = [{ type: "command", command: `node ${t.scriptRef} ${e.arg}`, timeout: 15 }];
    hooks[e.event] = [...(hooks[e.event] ?? []), group];
  }
  return { ...base, hooks };
}

function runtimeFile(): string {
  return fileURLToPath(new URL("./hookRuntime.js", import.meta.url));
}

function scriptContent(): string {
  const body = readFileSync(runtimeFile(), "utf8");
  return `// holy-time-is-money ${HOOK_VERSION} hook runtime. Generated: do not edit.\n// Update with: npx holy-time-is-money hooks install    Check with: npx holy-time-is-money doctor\n${body}`;
}

export interface InstallResult {
  written: string[];
  unchanged: string[];
  target: Target;
}

function putFile(path: string, content: string, r: InstallResult): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) {
    r.unchanged.push(path);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  r.written.push(path);
}

export function installHooks(dir: string, agent: Agent = "claude", scope: Scope = "project", home?: string): InstallResult {
  const t = target(dir, agent, scope, home);
  const before = readSettings(t.settings); // throws before anything is written
  const r: InstallResult = { written: [], unchanged: [], target: t };
  putFile(t.script, scriptContent(), r);
  try {
    chmodSync(t.script, 0o755);
  } catch {
    /* not fatal */
  }
  const after = mergeHooks(before, t);
  putFile(t.settings, JSON.stringify(after, null, 2) + "\n", r);
  return r;
}

export function uninstallHooks(dir: string, agent: Agent = "claude", scope: Scope = "project", home?: string): InstallResult {
  const t = target(dir, agent, scope, home);
  const r: InstallResult = { written: [], unchanged: [], target: t };
  if (!existsSync(t.settings)) return r;
  const after = stripOurs(readSettings(t.settings));
  putFile(t.settings, JSON.stringify(after, null, 2) + "\n", r);
  return r;
}

// ---------------------------------------------------------------- doctor

export interface Check {
  level: "ok" | "warn" | "fail";
  text: string;
}

export function doctor(dir: string, opts: { agent?: Agent; scope?: Scope; home?: string; maxAgeSec?: number; activity?: boolean; now?: number } = {}): Check[] {
  const agent = opts.agent ?? "claude";
  const home = opts.home ?? homedir();
  const checks: Check[] = [];
  const add = (level: Check["level"], text: string): void => void checks.push({ level, text });

  // Which settings file carries the hooks: the requested scope, else the first that has them.
  const scopes: Scope[] = opts.scope ? [opts.scope] : ["project", "local", "user"];
  let found: { t: Target; s: Settings } | undefined;
  for (const sc of scopes) {
    const t = target(dir, agent, sc, home);
    let s: Settings;
    try {
      s = readSettings(t.settings);
    } catch (e) {
      add("fail", (e as Error).message);
      continue;
    }
    if (Object.values(s.hooks ?? {}).some((gs) => gs.some((g) => (g.hooks ?? []).some(ours)))) {
      found = { t, s };
      break;
    }
  }
  if (!found) {
    add("fail", `no holy-time-is-money hooks in ${scopes.map((sc) => target(dir, agent, sc, home).settings).join(", ")}: run \`npx holy-time-is-money hooks install\``);
  } else {
    add("ok", `hooks configured in ${found.t.settings}`);
    for (const e of EVENTS[agent]) {
      const has = (found.s.hooks?.[e.event] ?? []).some((g) => (g.hooks ?? []).some(ours));
      if (has) add("ok", `${e.event} hook`);
      else add(e.required ? "fail" : "warn", `${e.event} hook missing: rerun \`npx holy-time-is-money hooks install\``);
    }
    const ss = (found.s.hooks?.["SessionStart"] ?? []).find((g) => (g.hooks ?? []).some(ours));
    if (ss && ss.matcher && agent === "claude") {
      for (const src of ["startup", "resume", "compact"]) if (!new RegExp(`^(${ss.matcher})$`).test(src)) add("fail", `SessionStart matcher "${ss.matcher}" skips "${src}": new sessions or successors start without the rules`);
    }
    // The script the settings point at.
    const scriptPath = found.t.script;
    if (!existsSync(scriptPath)) add("fail", `hook script missing: ${scriptPath}`);
    else {
      const head = readFileSync(scriptPath, "utf8").slice(0, 200);
      const m = /holy-time-is-money (\S+) hook runtime/.exec(head);
      if (!m) add("fail", `${scriptPath} is not a holy-time-is-money hook script`);
      else if (m[1] !== HOOK_VERSION) add("warn", `hook script is ${m[1]}, this CLI is ${HOOK_VERSION}: run \`npx holy-time-is-money hooks install\``);
      else add("ok", `hook script ${HOOK_VERSION}`);
      // Smoke test: the installed script must block a slow foreground step.
      let blockOn = true;
      try {
        blockOn = loadConfig(dir).block;
      } catch {
        /* reported below */
      }
      const r = spawnSync(process.execPath, [scriptPath, "pre-tool-use"], {
        input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "doctor", tool_name: agent === "claude" ? "Bash" : "run_shell_command", tool_input: { command: "git clone https://example.invalid/doctor.git" }, cwd: dir }),
        encoding: "utf8",
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir, GEMINI_PROJECT_DIR: dir, HTIM_STEPS: join(dir, ".htim", "run", "doctor-steps.tsv") },
        timeout: 15000,
      });
      if (!blockOn) add("warn", "smoke test skipped: blocking is off in .htim.json");
      else if (r.status === 2 && /blocked/.test(r.stderr)) add("ok", "hook script blocks a slow foreground step (smoke test)");
      else add("fail", `hook script did not block the smoke-test step (exit ${r.status}): ${(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
    }
  }

  // Hooks switched off.
  for (const sc of ["project", "local", "user"] as Scope[]) {
    const t = target(dir, agent, sc, home);
    try {
      if (readSettings(t.settings).disableAllHooks === true) add("fail", `disableAllHooks is true in ${t.settings}: every hook is off`);
    } catch {
      /* reported above */
    }
  }
  try {
    const cfg = loadConfig(dir);
    if (!cfg.block) add("warn", ".htim.json has block: false: slow foreground steps are only reported, not blocked");
    if (!cfg.handoverGate) add("warn", ".htim.json has handoverGate: false: agent launches are not checked for the handover block");
  } catch (e) {
    add("fail", `.htim.json is not valid JSON: ${(e as Error).message}`);
  }

  // Evidence that the hooks actually run.
  const p = pathsFor(dir);
  if (opts.activity !== false) {
    const steps = readSteps(p.steps);
    const last = steps.length ? Math.max(...steps.map((s) => s.at)) : undefined;
    const maxAge = opts.maxAgeSec ?? 86400;
    const now = opts.now ?? Date.now();
    if (last === undefined) add("fail", `${p.steps}: no step recorded: the hooks have never run here. Start an agent session in this project, then rerun doctor (CI: --no-activity)`);
    else if ((now - last) / 1000 > maxAge) add("fail", `${p.steps}: last write ${fmtDur((now - last) / 1000)} ago (more than ${fmtDur(maxAge)}): enforcement looks off`);
    else add("ok", `${p.steps}: last write ${fmtDur((now - last) / 1000)} ago, ${steps.length} steps`);
  }
  if (existsSync(p.errors) && statSync(p.errors).size > 0) {
    const lines = readFileSync(p.errors, "utf8").trim().split("\n");
    add("warn", `${lines.length} hook error(s) in ${p.errors}; last: ${lines[lines.length - 1]}`);
  }
  return checks;
}

// ---------------------------------------------------------------- commands

export const HOOKS_HELP = `Usage: holy-time-is-money hooks <install|uninstall|status> [path] [options]

Install the enforcement hooks into an agent's hook config. Existing hooks and
settings are kept; running it again changes nothing.

  install     copy the hook runtime to <agent dir>/hooks/${SCRIPT_NAME} and merge
              PreToolUse, PostToolUse(+Failure), SessionStart and
              UserPromptSubmit hooks into the settings
  uninstall   remove only our hooks
  status      same as doctor --no-activity

What the hooks do:
  PreToolUse        times every tool call; blocks a slow shell step in the
                    foreground (measured in .htim/steps.tsv, or on the default
                    list: builds, test suites, clones, worktree add, deploys)
                    unless it runs in background or under wait-active; blocks
                    \`claude -p\` / \`codex exec\` / \`gemini -p\` without the handover block
  PostToolUse       writes .htim/steps.tsv; feedback when a step takes > 3x its
                    median, or held the session > 2 min in the foreground
  SessionStart      rules + top 3 measured wastes + open speedups, on startup,
                    resume, clear and compact
  UserPromptSubmit  one short reminder line

Options:
  --agent <claude|gemini>   default claude (.claude/settings.json);
                            gemini writes .gemini/settings.json
  --local                   .claude/settings.local.json (not committed)
  --user                    ~/.claude/settings.json: every project on this machine

Tuning: .htim.json in the project (slowSeconds, factor, foregroundSeconds,
slow, allow, handoverGate, handoverAgentTool, block). See docs/enforcement.md.`;

function scopeOf(p: { flags: Set<string> }): Scope {
  if (p.flags.has("--user") && p.flags.has("--local")) throw new UsageError("--user and --local together");
  return p.flags.has("--user") ? "user" : p.flags.has("--local") ? "local" : "project";
}

function agentOf(v: string | undefined): Agent {
  const a = v ?? "claude";
  if (a !== "claude" && a !== "gemini") throw new UsageError(`--agent must be claude or gemini (other agents: see docs/enforcement.md)`);
  return a;
}

function dirOf(p: { positionals: string[] }, max = 1): string {
  if (p.positionals.length > max) throw new UsageError("give at most one path");
  const dir = resolve(p.positionals[0] ?? ".");
  if (!existsSync(dir)) throw new UsageError(`no such directory: ${dir}`);
  return dir;
}

function printChecks(checks: Check[]): number {
  for (const c of checks) process.stdout.write(`${c.level === "ok" ? "ok  " : c.level === "warn" ? "warn" : "FAIL"}  ${c.text}\n`);
  const fails = checks.filter((c) => c.level === "fail").length;
  process.stdout.write(fails === 0 ? "doctor: ok\n" : `doctor: FAIL (${fails})\n`);
  return fails === 0 ? 0 : 1;
}

export function hooksCommand(argv: string[]): number {
  const [sub, ...rest] = argv;
  const p = parseArgs(rest, { flags: ["--local", "--user"], values: ["--agent"] });
  const agent = agentOf(one(p, "--agent"));
  const scope = scopeOf(p);
  const dir = dirOf(p);
  if (sub === "install" || sub === "uninstall") {
    const r = sub === "install" ? installHooks(dir, agent, scope) : uninstallHooks(dir, agent, scope);
    for (const f of r.written) process.stdout.write(`wrote      ${f}\n`);
    for (const f of r.unchanged) process.stdout.write(`unchanged  ${f}\n`);
    if (sub === "install") process.stdout.write(`\nHooks on for ${agent} (${scope}). Check: npx holy-time-is-money doctor\n`);
    return 0;
  }
  if (sub === "status") return printChecks(doctor(dir, { agent, scope: argv.includes("--user") || argv.includes("--local") ? scope : undefined, activity: false }));
  throw new UsageError(`unknown hooks subcommand "${sub ?? ""}" (install, uninstall, status)`);
}

export const DOCTOR_HELP = `Usage: holy-time-is-money doctor [path] [options]

Exit 1 when enforcement is off: hooks missing from the agent config, a
required event without our hook, the hook script missing or not blocking a
slow step (it is run as a smoke test), disableAllHooks set, or no recent write
to .htim/steps.tsv. Use it in CI and as a session-start self-check.

Options:
  --agent <claude|gemini>  default claude
  --local | --user         check only that settings scope (default: first scope that has the hooks)
  --max-age <dur>          steps.tsv must have a write this recent (default 24h)
  --no-activity            skip the steps.tsv check (CI, fresh clones)`;

export function doctorCommand(argv: string[]): number {
  const p = parseArgs(argv, { flags: ["--local", "--user", "--no-activity"], values: ["--agent", "--max-age"] });
  const scope = p.flags.has("--user") || p.flags.has("--local") ? scopeOf(p) : undefined;
  const maxAge = one(p, "--max-age");
  return printChecks(doctor(dirOf(p), { agent: agentOf(one(p, "--agent")), scope, activity: !p.flags.has("--no-activity"), maxAgeSec: maxAge ? parseDuration(maxAge) : undefined }));
}

export const HANDOVER_HELP = `Usage: holy-time-is-money handover [path]

Print the block every handover prompt must contain: the rules, the measured
top wastes from .htim/steps.tsv, the open speedups from .htim/speedups.tsv and
unexplained idle resources since the last handover (htim idle),
between ${"<!-- htim:handover:start -->"} and ${"<!-- htim:handover:end -->"}.

  npx holy-time-is-money handover >> brief.md
  claude -p "$(cat brief.md)"

The PreToolUse hook blocks \`claude -p\`, \`codex exec\` and \`gemini -p\` when the
prompt (or a file the command reads) lacks it.`;

export function handoverCommand(argv: string[]): number {
  const p = parseArgs(argv, {});
  const dir = dirOf(p);
  process.stdout.write(handoverBlock(pathsFor(dir), handoverIdleLines(dir)));
  markHandover(dir);
  return 0;
}

export const VERIFY_HELP = `Usage: holy-time-is-money verify-handover <file|->

Exit 0 when the handover prompt contains the wall-time block (markers, the
three sections, at least one rule); exit 1 and name what is missing otherwise.
Use it as a CI gate on prompt files or in a launcher script.`;

export function verifyHandoverCommand(argv: string[]): number {
  const p = parseArgs(argv, {});
  if (p.positionals.length !== 1) throw new UsageError("give one file (or - for stdin)");
  const f = p.positionals[0]!;
  let text: string;
  if (f === "-") text = readStdin();
  else {
    if (!existsSync(f)) throw new UsageError(`no such file: ${f}`);
    text = readFileSync(f, "utf8");
  }
  const r = verifyHandoverText(text);
  if (r.ok) {
    process.stdout.write(`OK handover block present in ${f}\n`);
    return 0;
  }
  process.stdout.write(`NOT OK ${f} lacks the wall-time handover block; missing: ${r.missing.join(", ")}\nFix: npx holy-time-is-money handover >> ${f === "-" ? "<prompt file>" : f}\n`);
  return 1;
}

export const SPEEDUP_HELP = `Usage: holy-time-is-money speedup <add|done|list|close|reopen> ...

Open speedups are carried into every session start and every handover block.

  speedup add "<where> <cost now> -> <fix>"
  speedup done <id> [--note "<before> -> <after>, how measured"]
  speedup list [--all]         default: manual entries, then the top auto entries by cost (10 in all)
  speedup close --auto         close every open auto entry (status change; rows stay)
  speedup reopen --auto        reopen the entries that close --auto closed

The PostToolUse hook keeps one auto entry per label (a counter and the cost of
the day), created only once the label costs 30 minutes a day. File: .htim/speedups.tsv`;

export function speedupCommand(argv: string[]): number {
  const [sub, ...rest] = argv;
  const p = parseArgs(rest, { flags: ["--all", "--auto"], values: ["--note", "--dir"] });
  const paths = pathsFor(resolve(one(p, "--dir") ?? "."));
  if (sub === "add") {
    const text = p.positionals.join(" ").trim();
    if (!text) throw new UsageError('give the speedup text: speedup add "<where> <cost> -> <fix>"');
    const s = addSpeedup(paths.speedups, text);
    process.stdout.write(`#${s.id} open  ${s.text}\n`);
    return 0;
  }
  if (sub === "done") {
    const id = Number(p.positionals[0]);
    if (!Number.isInteger(id)) throw new UsageError("give the speedup id");
    if (!closeSpeedup(paths.speedups, id, one(p, "--note") ?? "")) throw new UsageError(`no speedup #${id}`);
    process.stdout.write(`#${id} done\n`);
    return 0;
  }
  if (sub === "close" || sub === "reopen") {
    if (!p.flags.has("--auto")) throw new UsageError(`${sub} needs --auto (single entries: speedup done <id>)`);
    const n = sub === "close" ? bulkCloseAuto(paths.speedups) : reopenAuto(paths.speedups);
    process.stdout.write(`${sub === "close" ? "closed" : "reopened"} ${n} auto speedup${n === 1 ? "" : "s"}\n`);
    return 0;
  }
  if (sub === "list" || sub === undefined) {
    if (p.flags.has("--all")) {
      for (const s of readSpeedups(paths.speedups)) process.stdout.write(`#${s.id} ${s.status.padEnd(4)}  ${s.text}\n`);
      return 0;
    }
    const r = rankedOpen(paths.speedups);
    for (const s of r.shown.slice(0, 10)) process.stdout.write(`#${s.id} ${s.status.padEnd(4)}  ${s.text}\n`);
    if (r.shown.length > 10) process.stdout.write(`... ${r.shown.length - 10} more (htim speedup list --all)\n`);
    return 0;
  }
  throw new UsageError(`unknown speedup subcommand "${sub}"`);
}

export const HOOK_HELP = `Usage: holy-time-is-money hook <event> < input.json

Run one hook event with the JSON the agent sends on stdin (pre-tool-use,
post-tool-use, post-tool-use-failure, session-start, user-prompt-submit; the
Gemini names BeforeTool, AfterTool, BeforeAgent also work). Exit 2 + stderr
means blocked. For agents whose hooks you wire by hand.`;

export function hookCommand(argv: string[]): number {
  const r = hookMain(argv, readStdin());
  if (r.stdout) process.stdout.write(r.stdout + "\n");
  if (r.stderr) process.stderr.write(r.stderr + "\n");
  return r.code;
}

export const GUARD_HELP = `Usage: holy-time-is-money guard [--background] -- <command> [args...]

For agents without a hook mechanism: put this in front of shell commands
(an agent wrapper or a shell alias). It applies the same policy as the
PreToolUse hook: a slow step in the foreground is refused with exit 2 and the
rerun instructions; otherwise the command runs and its wall time goes to
.htim/steps.tsv.

  --background   the caller runs this detached (counts as background)`;

export async function guardCommand(argv: string[]): Promise<number> {
  const p = parseArgs(argv, { flags: ["--background"] });
  if (p.command.length === 0) throw new UsageError("no command given (put it after --)");
  const dir = process.cwd();
  const paths = pathsFor(dir);
  const command = p.command.join(" ");
  const ti: Record<string, unknown> = { command, run_in_background: p.flags.has("--background") };
  const gcfg = loadConfig(dir);
  const d = decideShell(command, ti, readSteps(paths.steps), gcfg, dir);
  const at = Date.now();
  if (!d.allow) {
    appendStep(paths.steps, { at, session: "guard", tool: "guard", label: d.label, seconds: 0, mode: d.mode, status: "blocked" });
    process.stderr.write((d.message ?? "blocked") + "\n");
    return 2;
  }
  const rc = await new Promise<number>((res) => {
    const child = spawn(p.command[0]!, p.command.slice(1), { stdio: "inherit" });
    child.on("error", () => res(127));
    child.on("exit", (code, sig) => res(code ?? (sig ? 143 : 1)));
  });
  const mode = isBackground(command, ti, gcfg) ? "bg" : isWrapped(command) ? "wrapped" : "fg";
  appendStep(paths.steps, { at, session: "guard", tool: "guard", label: labelFor(command), seconds: (Date.now() - at) / 1000, mode, status: rc === 0 ? "ok" : "fail" });
  return rc;
}
