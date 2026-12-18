import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  appendStep,
  decideShell,
  DEFAULT_CONFIG,
  defaultSlowKind,
  handoverBlock,
  HOOK_VERSION,
  isAgentLaunch,
  isBackground,
  labelFor,
  parseSteps,
  pathsFor,
  readSpeedups,
  readSteps,
  hasFixedTimeout,
  referencedFiles,
  stripFixedTimeout,
  topWastes,
  verifyHandoverText,
  wrapCommand,
} from "../src/hookRuntime.js";
import { doctor, installHooks, mergeHooks, stripOurs, target, uninstallHooks } from "../src/hooks.js";
import { cli, put, tmp } from "./helpers.js";

/** A project with the hooks installed into .claude/settings.json; `home` keeps the user scope out of the real one. */
function project(settings?: unknown): { dir: string; home: string } {
  const dir = tmp("htim-hooks-");
  const home = tmp("htim-home-");
  if (settings !== undefined) put(dir, ".claude/settings.json", JSON.stringify(settings, null, 2));
  return { dir, home };
}

const clean = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const e = { ...env };
  delete e["HTIM_STEPS"];
  delete e["HTIM_SPEEDUPS"];
  return e;
};
// The hooks must read the project's own files in these tests.
delete process.env["HTIM_STEPS"];
delete process.env["HTIM_SPEEDUPS"];

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run an event exactly as Claude Code does: the command string from settings.json, through sh. */
function fireClean(dir: string, event: string, input: Record<string, unknown>): Run {
  const s = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  const cmd = s.hooks[event]!.flatMap((g) => g.hooks).find((h) => h.command.includes("holy-time-is-money.mjs"))!.command;
  const r = spawnSync("sh", ["-c", cmd], {
    input: JSON.stringify({ session_id: "s1", cwd: dir, hook_event_name: event, ...input }),
    encoding: "utf8",
    env: clean({ ...process.env, CLAUDE_PROJECT_DIR: dir }),
  });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

const bash = (command: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ tool_name: "Bash", tool_input: { command, ...extra } });

function seed(dir: string, label: string, secs: number[], mode = "fg", session = "old"): void {
  const p = pathsFor(dir);
  let at = Date.now() - 3600_000;
  for (const s of secs) appendStep(p.steps, { at: (at += 1000), session, tool: "Bash", label, seconds: s, mode, status: "ok" });
}

// ------------------------------------------------------------ units

test("labels: main command, wrappers and env stripped, wait-active and sh -c unwrapped", () => {
  assert.equal(labelFor("cd app && npm test -- --watch=false"), "npm test");
  assert.equal(labelFor("FOO=1 npx jest -w 2 src/a.test.ts"), "jest");
  assert.equal(labelFor("python -m pytest tests/x"), "python -m pytest");
  assert.equal(labelFor("./gradlew assembleDebug --offline"), "gradlew assembleDebug");
  assert.equal(labelFor("git worktree add ../w main"), "git worktree add");
  assert.equal(labelFor("npx holy-time-is-money wait-active --limit 5m -- sh -c 'cd a && cargo test'"), "cargo test");
  assert.equal(labelFor("npm test 2>&1 | tail -5"), "npm test");
  assert.equal(labelFor("node node_modules/holy-time-is-money/dist/src/cli.js wait-active --limit 5m -- make all"), "make all", "CLI by path");
  assert.equal(labelFor("npm ci && npm run build; echo rc=$?; tail -3 log"), "npm ci && npm run build", "compound: time is not charged to one part");
  assert.equal(labelFor("cat a.txt"), "cat");
  assert.equal(labelFor("for i in 1 2 3; do heavy --label t -- npm test; tail -1 log; done"), "heavy", "loop keywords are structure (found live)");
  assert.equal(labelFor("if true; then cargo build; fi"), "cargo build");
});

test("here-document bodies are data: not labelled, not on the slow list, not an agent launch (found live)", () => {
  const cmd = "python3 - <<'EOF'\nprint('npm test')\n# claude -p hi\nEOF\nls";
  assert.equal(labelFor(cmd), "python3");
  assert.equal(defaultSlowKind(cmd, DEFAULT_CONFIG), undefined);
  assert.ok(!isAgentLaunch(cmd));
  assert.equal(defaultSlowKind("cat > x <<EOF\nhi\nEOF\nnpm test", DEFAULT_CONFIG), "test suite", "the command after the body still counts");
});

test("default slow list: builds, test suites, clones, worktree add, deploys; not ordinary commands", () => {
  for (const c of ["npm test", "pnpm run build", "cargo test --all", "git clone https://x/y", "git worktree add ../x", "kubectl apply -f k.yaml", "wrangler deploy", "./gradlew test", "xcodebuild -scheme A test", "docker build ."]) {
    assert.ok(defaultSlowKind(c, DEFAULT_CONFIG), c);
  }
  for (const c of ["ls -la", "git status", "cat package.json", "grep -r foo src", "npm view x version"]) assert.equal(defaultSlowKind(c, DEFAULT_CONFIG), undefined, c);
});

test("wrappers with operands: timeout/gtimeout duration, nice -n N, ionice -c N are skipped", () => {
  for (const [c, kind] of [
    ["timeout 600 npm test", "test suite"],
    ["gtimeout 10m cargo build", "build"],
    ["timeout -s KILL -k 5 600 make", "build"],
    ["timeout --signal=TERM 1h git clone https://x/y", "clone"],
    ["nice -n 10 make", "build"],
    ["ionice -c 3 npm run build", "build"],
    ["ionice -c 2 -n 7 nice -n 5 pytest", "test suite"],
    ["sudo -u ci timeout 300 ./gradlew test", "build"],
  ] as const) assert.equal(defaultSlowKind(c, DEFAULT_CONFIG), kind, c);
  assert.equal(labelFor("timeout 600 npm test"), "npm test");
  assert.equal(labelFor("nice -n 10 make all"), "make all");
  assert.equal(labelFor("ionice -c 3 cargo build"), "cargo build");
  assert.equal(defaultSlowKind("timeout 5 ls -la", DEFAULT_CONFIG), undefined, "a fast command under timeout stays allowed");
});

test("nested shells: sh/bash/zsh -c '<str>' is parsed, also -lc and inside compound lines", () => {
  for (const c of ["bash -c 'npm test'", 'sh -c "cd app && cargo test"', "zsh -lc 'make all'", "cd x && bash -c 'npm run build'", "timeout 600 bash -c 'npm test'", "/bin/bash -e -c 'git clone https://x/y'"]) {
    assert.ok(defaultSlowKind(c, DEFAULT_CONFIG), c);
  }
  assert.equal(labelFor("bash -c 'npm test'"), "npm test");
  assert.equal(labelFor("zsh -lc 'cd a && cargo test'"), "cargo test");
  assert.equal(labelFor("timeout 600 bash -c 'npm test'"), "npm test");
  assert.equal(defaultSlowKind("bash -c 'ls -la'", DEFAULT_CONFIG), undefined);
  assert.equal(defaultSlowKind("bash script.sh", DEFAULT_CONFIG), undefined);
});

test("fixed timeouts are found and stripped for the wait-active suggestion", () => {
  assert.ok(hasFixedTimeout("timeout 600 npm test"));
  assert.ok(hasFixedTimeout("cd a && gtimeout -k 5 10m make"));
  assert.ok(!hasFixedTimeout("npm test -- --testTimeout 600"));
  assert.equal(stripFixedTimeout("timeout 600 npm test"), "npm test");
  assert.equal(stripFixedTimeout("cd a && timeout -s KILL -k 5 10m make all"), "cd a && make all");
  assert.equal(stripFixedTimeout("timeout --signal=TERM 1h bash -c 'npm test'"), "bash -c 'npm test'");
});

test("background detection and agent launches", () => {
  assert.ok(isBackground("npm test", { run_in_background: true }));
  assert.ok(isBackground("npm test", { is_background: true }));
  assert.ok(isBackground("make all > log 2>&1 &", {}));
  assert.ok(isBackground("nohup npm test > t.log 2>&1", {}));
  assert.ok(!isBackground("a && b", {}));
  assert.ok(isAgentLaunch('claude -p "$(cat brief.md)"'));
  assert.ok(isAgentLaunch("codex exec 'do it'"));
  assert.ok(isAgentLaunch("gemini -p hi"));
  assert.ok(!isAgentLaunch("echo claude"));
});

test("wait-active suggestion: simple commands as they are, compound ones through sh -c", () => {
  assert.equal(wrapCommand("npm test", "10m"), "npx holy-time-is-money wait-active --limit 10m --summary -- npm test");
  assert.equal(wrapCommand("cd x && npm test", "10m"), "npx holy-time-is-money wait-active --limit 10m --summary -- sh -c 'cd x && npm test'");
  assert.match(wrapCommand("FOO=1 jest", "10m"), /-- sh -c 'FOO=1 jest'$/);
});

test("hook runtime version matches the package", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(HOOK_VERSION, pkg.version);
});

// ------------------------------------------------------------ install / merge

test("install merges into existing settings without clobbering, and is idempotent", () => {
  const mine = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
  const { dir } = project({ permissions: { allow: ["Bash(ls:*)"] }, model: "x", hooks: { PreToolUse: [mine], Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }] } });
  const r1 = installHooks(dir);
  assert.ok(r1.written.some((f) => f.endsWith(".claude/hooks/holy-time-is-money.mjs")));
  const s = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8"));
  assert.deepEqual(s.permissions, { allow: ["Bash(ls:*)"] });
  assert.equal(s.model, "x");
  assert.deepEqual(s.hooks.PreToolUse[0], mine, "existing hook kept first");
  assert.equal(s.hooks.Stop[0].hooks[0].command, "echo stop");
  for (const ev of ["PreToolUse", "PostToolUse", "PostToolUseFailure", "SessionStart", "UserPromptSubmit"]) {
    const ours = s.hooks[ev].filter((g: { hooks: { command: string }[] }) => g.hooks.some((h) => h.command.includes("holy-time-is-money.mjs")));
    assert.equal(ours.length, 1, ev);
  }
  assert.equal(s.hooks.SessionStart.at(-1).matcher, "startup|resume|clear|compact");
  const before = readFileSync(join(dir, ".claude/settings.json"), "utf8");
  const r2 = installHooks(dir);
  assert.equal(r2.written.length, 0, "second install writes nothing");
  assert.equal(readFileSync(join(dir, ".claude/settings.json"), "utf8"), before);
});

test("install refuses invalid JSON and writes nothing", () => {
  const { dir } = project();
  put(dir, ".claude/settings.json", "{ not json");
  assert.throws(() => installHooks(dir), /not valid JSON/);
  assert.equal(readFileSync(join(dir, ".claude/settings.json"), "utf8"), "{ not json");
  assert.ok(!existsSync(join(dir, ".claude/hooks/holy-time-is-money.mjs")));
  const r = cli(["hooks", "install", dir]);
  assert.equal(r.code, 125);
});

test("uninstall removes only our hooks; merge and strip round-trip", () => {
  const settings = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }] } };
  const { dir } = project(settings);
  installHooks(dir);
  uninstallHooks(dir);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8")), settings);
  const t = target(dir, "claude", "project");
  assert.deepEqual(stripOurs(mergeHooks({}, t)), {});
});

test("gemini and user scopes write their own files", () => {
  const { dir, home } = project();
  const g = installHooks(dir, "gemini", "project");
  const s = JSON.parse(readFileSync(join(dir, ".gemini/settings.json"), "utf8"));
  assert.ok(s.hooks.BeforeTool[0].hooks[0].command.includes("$GEMINI_PROJECT_DIR/.gemini/hooks/holy-time-is-money.mjs"));
  assert.ok(g.written.length >= 2);
  installHooks(dir, "claude", "user", home);
  const u = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
  assert.ok(u.hooks.PreToolUse[0].hooks[0].command.includes(join(home, ".claude/hooks/holy-time-is-money.mjs")));
});

test("init installs the hooks by default; --no-hooks does not", () => {
  const a = tmp();
  assert.equal(cli(["init", a]).code, 0);
  assert.ok(existsSync(join(a, ".claude/hooks/holy-time-is-money.mjs")));
  assert.match(readFileSync(join(a, ".claude/settings.json"), "utf8"), /pre-tool-use/);
  const b = tmp();
  assert.equal(cli(["init", b, "--no-hooks"]).code, 0);
  assert.ok(!existsSync(join(b, ".claude/settings.json")));
});

// ------------------------------------------------------------ PreToolUse

test("PreToolUse blocks a slow foreground step and says how to rerun it", () => {
  const { dir } = project();
  installHooks(dir);
  const r = fireClean(dir, "PreToolUse", bash("cd app && npm test"));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /blocked a slow step in the foreground: "npm test"/);
  assert.match(r.stderr, /run_in_background: true/);
  assert.match(r.stderr, /wait-active --limit 30m --summary -- sh -c 'cd app && npm test'/);
  const steps = readSteps(pathsFor(dir).steps);
  assert.deepEqual(steps.map((s) => [s.label, s.status]), [["npm test", "blocked"]]);
});

test("PreToolUse blocks timeout, nice, ionice and sh -c wrapped slow steps; a fixed timeout gets its own message", () => {
  const { dir } = project();
  installHooks(dir);
  for (const c of ["timeout 600 npm test", "gtimeout 10m npm test", "bash -c 'npm test'", "sh -c 'cd app && npm test'", "nice -n 10 make", "ionice -c 3 make", "timeout 600 bash -c 'npm test'"]) {
    assert.equal(fireClean(dir, "PreToolUse", bash(c)).code, 2, c);
  }
  const r = fireClean(dir, "PreToolUse", bash("timeout 600 npm test"));
  assert.match(r.stderr, /blocked a slow step under a fixed timeout: "npm test"/);
  assert.match(r.stderr, /Drop the timeout/);
  assert.match(r.stderr, /wait-active --limit 30m --summary -- npm test\n/);
  const plain = fireClean(dir, "PreToolUse", bash("npm test"));
  assert.match(plain.stderr, /blocked a slow step in the foreground/);
  assert.equal(fireClean(dir, "PreToolUse", bash("timeout 600 npm test", { run_in_background: true })).code, 0);
});

test("PreToolUse allows background, wait-active, ordinary commands and other tools", () => {
  const { dir } = project();
  installHooks(dir);
  assert.equal(fireClean(dir, "PreToolUse", bash("npm test", { run_in_background: true })).code, 0);
  assert.equal(fireClean(dir, "PreToolUse", bash("npx holy-time-is-money wait-active --limit 20m -- npm test")).code, 0);
  assert.equal(fireClean(dir, "PreToolUse", bash("git clone https://x/y.git > c.log 2>&1 &")).code, 0);
  assert.equal(fireClean(dir, "PreToolUse", bash("ls -la")).code, 0);
  assert.equal(fireClean(dir, "PreToolUse", { tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: "r1" }).code, 0);
});

test("PreToolUse: measured history overrides the default list in both directions", () => {
  const { dir } = project();
  installHooks(dir);
  seed(dir, "npm test", [2, 3, 2], "wrapped");
  assert.equal(fireClean(dir, "PreToolUse", bash("npm test")).code, 0, "3 fast measured runs: allowed");
  seed(dir, "sync.sh", [200]);
  const r = fireClean(dir, "PreToolUse", bash("./sync.sh --all"));
  assert.equal(r.code, 2, "not on the list, but measured slow");
  assert.match(r.stderr, /measured median 3m 20s over 1 run/);
});

test("PreToolUse: .htim.json allow and block:false", () => {
  const { dir } = project();
  installHooks(dir);
  put(dir, ".htim.json", JSON.stringify({ allow: ["^make lint"] }));
  assert.equal(fireClean(dir, "PreToolUse", bash("make lint")).code, 0);
  assert.equal(fireClean(dir, "PreToolUse", bash("make all")).code, 2);
  put(dir, ".htim.json", JSON.stringify({ block: false }));
  assert.equal(fireClean(dir, "PreToolUse", bash("make all")).code, 0);
});

test("PreToolUse: agent launch without the handover block is blocked; inline, file or generated block passes", () => {
  const { dir } = project();
  installHooks(dir);
  put(dir, "brief.md", "Do the thing.\n");
  const r = fireClean(dir, "PreToolUse", bash('claude -p "$(cat brief.md)" > out.log 2>&1 &'));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /without the handover block/);
  assert.match(r.stderr, /holy-time-is-money handover >> brief.md/);
  writeFileSync(join(dir, "brief.md"), "Do the thing.\n\n" + handoverBlock(pathsFor(dir)));
  assert.equal(fireClean(dir, "PreToolUse", bash('claude -p "$(cat brief.md)" > out.log 2>&1 &')).code, 0, "prompt file has the block");
  assert.equal(fireClean(dir, "PreToolUse", bash('codex exec "do it $(npx holy-time-is-money handover)" &')).code, 0, "block generated inline");
  const elsewhere = tmp("htim-cwd-");
  assert.equal(fireClean(dir, "PreToolUse", { ...bash(`cd ${dir} && claude -p "$(cat brief.md)" &`), cwd: elsewhere }).code, 0, "file found relative to a cd in the line (found live)");
  assert.deepEqual(referencedFiles('claude -p "$(cat $HTIM_T/brief.md)"', elsewhere), [], "unset variable: nothing found");
  process.env["HTIM_T"] = dir;
  assert.deepEqual(referencedFiles('claude -p "$(cat $HTIM_T/brief.md)"', elsewhere), [join(dir, "brief.md")], "$VAR expanded");
  delete process.env["HTIM_T"];
  put(dir, ".htim.json", JSON.stringify({ handoverAgentTool: true }));
  assert.equal(fireClean(dir, "PreToolUse", { tool_name: "Agent", tool_input: { prompt: "search" } }).code, 2);
  assert.equal(fireClean(dir, "PreToolUse", { tool_name: "Agent", tool_input: { prompt: "search\n" + handoverBlock(pathsFor(dir)) } }).code, 0);
});

// ------------------------------------------------------------ PostToolUse

test("PostToolUse writes a timing line: from duration_ms, or from the PreToolUse start time", () => {
  const { dir } = project();
  installHooks(dir);
  assert.equal(fireClean(dir, "PostToolUse", { ...bash("ls -la"), tool_use_id: "a", duration_ms: 1234 }).code, 0);
  fireClean(dir, "PreToolUse", { tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: "b" });
  assert.ok(existsSync(join(dir, ".htim/run/b")));
  fireClean(dir, "PostToolUse", { tool_name: "Grep", tool_input: { pattern: "x" }, tool_use_id: "b" });
  assert.ok(!existsSync(join(dir, ".htim/run/b")), "start file removed");
  fireClean(dir, "PostToolUseFailure", { ...bash("false"), tool_use_id: "c", duration_ms: 50 });
  const steps = readSteps(pathsFor(dir).steps);
  assert.deepEqual(steps.map((s) => [s.tool, s.label, s.mode, s.status]), [["Bash", "ls", "fg", "ok"], ["Grep", "Grep", "tool", "ok"], ["Bash", "false", "fg", "fail"]]);
  assert.equal(steps[0]!.seconds, 1.23);
  assert.ok(steps[1]!.seconds >= 0 && steps[1]!.seconds < 30);
  assert.ok(readFileSync(pathsFor(dir).steps, "utf8").startsWith("# time\tsession\ttool\tlabel\tseconds\tmode\tstatus\n"));
});

test("PostToolUse feedback: > 3x the rolling median names the step and the fix, and opens a speedup", () => {
  const { dir } = project();
  installHooks(dir);
  seed(dir, "cargo test", [100, 110, 120, 100], "wrapped");
  const quiet = fireClean(dir, "PostToolUse", { ...bash("npx htim wait-active --limit 5m -- cargo test"), tool_use_id: "q", duration_ms: 200_000 });
  assert.equal(quiet.stdout.trim(), "", "2x the median: no feedback");
  const r = fireClean(dir, "PostToolUse", { ...bash("npx htim wait-active --limit 5m -- cargo test"), tool_use_id: "x", duration_ms: 500_000 });
  const out = JSON.parse(r.stdout) as { decision: string; reason: string };
  assert.equal(out.decision, "block");
  assert.match(out.reason, /"cargo test" took 8m 20s, 4\.\dx its median/);
  assert.match(out.reason, /SPEEDUP: cargo test/);
  assert.equal(readSpeedups(pathsFor(dir).speedups).length, 0, "under 30 min a day: no ledger entry");
});

test("PostToolUse feedback: a long foreground step; none for background launches", () => {
  const { dir } = project();
  installHooks(dir);
  const r = fireClean(dir, "PostToolUse", { ...bash("./long.sh"), tool_use_id: "l", duration_ms: 150_000 });
  assert.match(JSON.parse(r.stdout).reason, /held this session in the foreground for 2m 30s/);
  const bg = fireClean(dir, "PostToolUse", { ...bash("./long.sh", { run_in_background: true }), tool_use_id: "m", duration_ms: 150_000 });
  assert.equal(bg.stdout.trim(), "");
  assert.equal(fireClean(dir, "PreToolUse", bash("./long.sh")).code, 2, "now measured slow: blocked next time");
  put(dir, ".htim.json", JSON.stringify({ allow: ["^\\./other\\.sh"] }));
  const allowed = fireClean(dir, "PostToolUse", { ...bash("./other.sh"), tool_use_id: "n", duration_ms: 150_000 });
  assert.equal(allowed.stdout.trim(), "", "an allowed command gets no foreground feedback");
});

// ------------------------------------------------------------ SessionStart / UserPromptSubmit

test("SessionStart injects rules, top wastes of earlier sessions and open speedups, on every source", () => {
  const { dir } = project();
  installHooks(dir);
  seed(dir, "npm test", [300, 280], "fg", "earlier");
  seed(dir, "cargo build", [90], "fg", "earlier");
  seed(dir, "mine", [999], "fg", "s1");
  cli(["speedup", "add", "--dir", dir, "unit tests 5m -> shard"]);
  for (const source of ["startup", "resume", "compact"]) {
    const r = fireClean(dir, "SessionStart", { source });
    assert.equal(r.code, 0);
    const ctx = JSON.parse(r.stdout).hookSpecificOutput as { hookEventName: string; additionalContext: string };
    assert.equal(ctx.hookEventName, "SessionStart");
    assert.match(ctx.additionalContext, /background|wait-active/);
    assert.match(ctx.additionalContext, /htim idle reason/);
    assert.ok(ctx.additionalContext.split("\n").length <= 5, "SessionStart: 5 lines at most");
    assert.match(ctx.additionalContext, /1\. npm test: 2 runs, 9m 40s total/);
    assert.match(ctx.additionalContext, /2\. cargo build/);
    assert.doesNotMatch(ctx.additionalContext, /mine/, "the current session is not an earlier one");
    assert.match(ctx.additionalContext, /#1 unit tests 5m -> shard/);
  }
  const starts = readSteps(pathsFor(dir).steps).filter((s) => s.label === "session-start");
  assert.deepEqual(starts.map((s) => s.status), ["startup", "resume", "compact"]);
});

test("UserPromptSubmit adds one short line, once per session id", () => {
  const { dir } = project();
  installHooks(dir);
  seed(dir, "npm test", [300]);
  const first = fireClean(dir, "UserPromptSubmit", { prompt: "hi" });
  const ctx = JSON.parse(first.stdout).hookSpecificOutput.additionalContext as string;
  assert.equal(ctx.split("\n").length, 1);
  assert.match(ctx, /Top waste: npm test 5m 00s/);
  assert.equal(fireClean(dir, "UserPromptSubmit", { prompt: "again" }).stdout.trim(), "", "same session: silent");
  const other = fireClean(dir, "UserPromptSubmit", { prompt: "hi", session_id: "s2" });
  assert.match(other.stdout, /Top waste/, "a new session id gets its line");
});

// ------------------------------------------------------------ auto speedups: dedupe, threshold, top 10, bulk close

const autoSlow = (dir: string, id: string, ms: number): Run => fireClean(dir, "PostToolUse", { ...bash("./slow.sh", { run_in_background: false }), tool_use_id: id, duration_ms: ms });
const manyAuto = (dir: string, n: number): void => {
  const path = pathsFor(dir).speedups;
  const lines = ["# id\ttime\tstatus\ttext"];
  for (let i = 1; i <= n; i++) lines.push(`${i}\t2026-12-01T00:00:00.000Z\topen\tnode: 2m59s vs median 6.8s (n=20) -> find what changed, fix, record before/after`);
  put(dir, ".htim/speedups.tsv", lines.join("\n") + "\n");
  void path;
};

test("auto speedup: two slow steps with the same label make one entry with count 2", () => {
  const { dir } = project();
  installHooks(dir);
  autoSlow(dir, "a", 1_000_000);
  autoSlow(dir, "b", 1_000_000);
  const all = readSpeedups(pathsFor(dir).speedups);
  assert.equal(all.length, 1);
  assert.match(all[0]!.text, /^\[auto\] slow\.sh: 2x/);
});

test("auto speedup: a label under 30 minutes a day makes no entry", () => {
  const { dir } = project();
  installHooks(dir);
  autoSlow(dir, "a", 600_000);
  autoSlow(dir, "b", 600_000);
  assert.equal(readSpeedups(pathsFor(dir).speedups).length, 0);
});

test("speedup list: default top 10 by cost, manual first; --all shows everything", () => {
  const { dir } = project();
  const path = pathsFor(dir).speedups;
  const lines = ["# id\ttime\tstatus\ttext"];
  for (let i = 1; i <= 15; i++) lines.push(`${i}\t2026-12-01T00:00:00.000Z\topen\t[auto] job${i}: 1x slow, cost=${i * 100}s today -> fix`);
  lines.push("16\t2026-12-01T00:00:00.000Z\topen\tmy own idea -> do it");
  put(dir, ".htim/speedups.tsv", lines.join("\n") + "\n");
  void path;
  const out = cli(["speedup", "list", "--dir", dir]).stdout.trim().split("\n");
  assert.equal(out.length, 11, "10 rows + the more-line");
  assert.match(out[0]!, /#16 .*my own idea/);
  assert.match(out[1]!, /job15/);
  assert.match(out[10]!, /6 more/);
  assert.equal(cli(["speedup", "list", "--dir", dir, "--all"]).stdout.trim().split("\n").length, 16);
});

test("speedup close --auto closes auto entries only, rows stay; reopen --auto restores", () => {
  const { dir } = project();
  manyAuto(dir, 5);
  cli(["speedup", "add", "--dir", dir, "manual one -> fix"]);
  const r = cli(["speedup", "close", "--auto", "--dir", dir]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /closed 5 auto/);
  const all = readSpeedups(pathsFor(dir).speedups);
  assert.equal(all.length, 6, "rows are kept");
  assert.deepEqual(all.map((s) => s.status), ["done", "done", "done", "done", "done", "open"]);
  assert.match(cli(["speedup", "reopen", "--auto", "--dir", dir]).stdout, /reopened 5 auto/);
  assert.equal(readSpeedups(pathsFor(dir).speedups).filter((s) => s.status === "open").length, 6);
});

test("handover block: top 10 by cost, open count of manual entries only", () => {
  const { dir } = project();
  const lines = ["# id\ttime\tstatus\ttext"];
  for (let i = 1; i <= 15; i++) lines.push(`${i}\t2026-12-01T00:00:00.000Z\topen\t[auto] job${i}: 1x slow, cost=${i * 100}s today -> fix`);
  lines.push("16\t2026-12-01T00:00:00.000Z\topen\tmy own idea -> do it");
  put(dir, ".htim/speedups.tsv", lines.join("\n") + "\n");
  const b = handoverBlock(pathsFor(dir));
  assert.match(b, /- 1 open manual/);
  assert.equal((b.match(/^- #\d+ /gm) ?? []).length, 10);
  assert.doesNotMatch(b, /16 open/);
});

test("SessionStart: 5 lines at most even with thousands of open entries", () => {
  const { dir } = project();
  installHooks(dir);
  manyAuto(dir, 300);
  const ctx = JSON.parse(fireClean(dir, "SessionStart", { source: "startup" }).stdout).hookSpecificOutput.additionalContext as string;
  assert.ok(ctx.split("\n").length <= 5);
  assert.ok(ctx.length <= 1500);
});

test("PostToolUse feedback: silent under 120 s", () => {
  const { dir } = project();
  installHooks(dir);
  seed(dir, "cargo test", [5, 5, 5, 5], "fg");
  assert.equal(fireClean(dir, "PostToolUse", { ...bash("cargo test"), tool_use_id: "z", duration_ms: 90_000 }).stdout.trim(), "");
});

test("a broken config never breaks the agent: exit 0, error logged, doctor reports it", () => {
  const { dir, home } = project();
  installHooks(dir);
  put(dir, ".htim.json", "{ broken");
  const r = fireClean(dir, "PreToolUse", bash("npm test"));
  assert.equal(r.code, 0);
  assert.match(readFileSync(join(dir, ".htim/hook-errors.log"), "utf8"), /pre/);
  const checks = doctor(dir, { home, activity: false });
  assert.ok(checks.some((c) => c.level === "fail" && /\.htim\.json/.test(c.text)));
});

// ------------------------------------------------------------ handover

test("handover block passes verify; a prompt without it fails with the fix", () => {
  const { dir } = project();
  seed(dir, "npm test", [120]);
  const out = cli(["handover", dir]);
  assert.equal(out.code, 0);
  assert.match(out.stdout, /### Measured top wastes\n1\. npm test/);
  assert.ok(verifyHandoverText(out.stdout).ok);
  const f = put(dir, "brief.md", "Next: finish the release.\n");
  const bad = cli(["verify-handover", f]);
  assert.equal(bad.code, 1);
  assert.match(bad.stdout, /NOT OK .* missing: <!-- htim:handover:start -->/);
  assert.match(bad.stdout, /Fix: npx holy-time-is-money handover >> /);
  writeFileSync(f, "Next: finish the release.\n\n" + out.stdout);
  assert.equal(cli(["verify-handover", f]).code, 0);
  assert.equal(cli(["verify-handover", "-"], { input: out.stdout }).code, 0);
  const gutted = out.stdout.replace("### Open speedups", "");
  assert.deepEqual(verifyHandoverText(gutted).missing, ["### Open speedups"]);
});

test("speedup add / done / list", () => {
  const dir = tmp();
  assert.match(cli(["speedup", "add", "--dir", dir, "ci 20m -> cache"]).stdout, /#1 open/);
  assert.match(cli(["speedup", "add", "--dir", dir, "ci 20m -> cache"]).stdout, /#1 open/, "same text: no duplicate");
  cli(["speedup", "add", "--dir", dir, "build 4m -> incremental"]);
  assert.equal(cli(["speedup", "done", "--dir", dir, "1", "--note", "20m -> 6m, 5 runs"]).code, 0);
  assert.equal(cli(["speedup", "list", "--dir", dir]).stdout, "#2 open  build 4m -> incremental\n");
  assert.match(cli(["speedup", "list", "--dir", dir, "--all"]).stdout, /#1 done  ci 20m -> cache \[done: 20m -> 6m, 5 runs\]/);
});

// ------------------------------------------------------------ doctor

test("doctor: fails without hooks, passes after install and a recorded step, fails when hooks are off or stale", () => {
  const { dir, home } = project();
  const none = doctor(dir, { home, activity: false });
  assert.ok(none.some((c) => c.level === "fail" && /no holy-time-is-money hooks/.test(c.text)));
  installHooks(dir);
  const noSteps = doctor(dir, { home });
  assert.ok(noSteps.some((c) => c.level === "fail" && /no step recorded/.test(c.text)), "fresh install, never ran");
  assert.ok(doctor(dir, { home, activity: false }).every((c) => c.level !== "fail"), "config-only check passes");
  fireClean(dir, "SessionStart", { source: "startup" });
  const ok = doctor(dir, { home });
  assert.ok(ok.every((c) => c.level !== "fail"), JSON.stringify(ok));
  assert.ok(ok.some((c) => /smoke test/.test(c.text) && c.level === "ok"));
  const stale = doctor(dir, { home, now: Date.now() + 3 * 86400_000 });
  assert.ok(stale.some((c) => c.level === "fail" && /enforcement looks off/.test(c.text)));
  put(home, ".claude/settings.json", JSON.stringify({ disableAllHooks: true }));
  assert.ok(doctor(dir, { home }).some((c) => c.level === "fail" && /disableAllHooks/.test(c.text)));
});

test("doctor: a removed event, a missing script and a SessionStart matcher that skips compact all fail; CLI exit code", () => {
  const { dir, home } = project();
  installHooks(dir);
  fireClean(dir, "SessionStart", {});
  const path = join(dir, ".claude/settings.json");
  const s = JSON.parse(readFileSync(path, "utf8"));
  delete s.hooks.PostToolUse;
  s.hooks.SessionStart.at(-1).matcher = "startup";
  writeFileSync(path, JSON.stringify(s));
  const c = doctor(dir, { home });
  assert.ok(c.some((x) => x.level === "fail" && /PostToolUse hook missing/.test(x.text)));
  assert.ok(c.some((x) => x.level === "fail" && /skips "compact"/.test(x.text)));
  const r = cli(["doctor", dir], { env: { HOME: home } });
  assert.equal(r.code, 1);
  assert.match(r.stdout, /doctor: FAIL/);
  installHooks(dir);
  assert.equal(cli(["doctor", dir], { env: { HOME: home } }).code, 0);
  writeFileSync(join(dir, ".claude/hooks/holy-time-is-money.mjs"), "// holy-time-is-money 0.2.0 hook runtime\nprocess.exit(0)\n");
  assert.ok(doctor(dir, { home }).some((x) => x.level === "fail" && /did not block the smoke-test step/.test(x.text)));
});

// ------------------------------------------------------------ guard

test("guard: refuses a slow foreground step with exit 2, runs others and records them", () => {
  const dir = tmp();
  const blocked = cli(["guard", "--", "git", "clone", "https://example.invalid/x.git"], { cwd: dir });
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /blocked a slow step/);
  const ran = cli(["guard", "--", process.execPath, "-e", "process.exit(3)"], { cwd: dir });
  assert.equal(ran.code, 3);
  const steps = parseSteps(readFileSync(join(dir, ".htim/steps.tsv"), "utf8"));
  assert.deepEqual(steps.map((s) => s.status), ["blocked", "fail"]);
});

test("top wastes rank by total wall time and skip short steps", () => {
  const now = Date.now();
  const steps = [
    { at: now, session: "a", tool: "Bash", label: "a", seconds: 30, mode: "fg", status: "ok" },
    { at: now, session: "a", tool: "Bash", label: "b", seconds: 100, mode: "wrapped", status: "ok" },
    { at: now, session: "a", tool: "Bash", label: "c", seconds: 1, mode: "fg", status: "ok" },
    { at: now, session: "a", tool: "Bash", label: "d", seconds: 500, mode: "bg", status: "ok" },
  ];
  assert.deepEqual(topWastes(steps).map((w) => w.label), ["b", "a"]);
});

test("backgroundWrappers: configured wrapper counts as background, bare clone stays blocked", () => {
  const cfg = { ...DEFAULT_CONFIG, backgroundWrappers: ["scripts/bg"] };
  const wrapped = "/home/dev/project/scripts/bg W1-clone -- git clone https://x/y.git /tmp/y";
  assert.ok(isBackground(wrapped, {}, cfg));
  assert.ok(isBackground("./scripts/bg id -- npm test", {}, cfg));
  assert.ok(!isBackground(wrapped, {}));
  assert.ok(!isBackground("git clone https://x/y.git", {}, cfg));
  assert.ok(!isBackground("scripts/bg id -- true && git clone https://x/y.git", {}, cfg));
  assert.ok(decideShell(wrapped, {}, [], cfg, "/tmp").allow);
  assert.ok(!decideShell("git clone https://x/y.git /tmp/y", {}, [], cfg, "/tmp").allow);
});

test("labels: tail -f (-F, --follow) is its own step, plain tail stays tail, pipe-tail labels the producer", () => {
  assert.equal(labelFor("tail -n 20 f"), "tail");
  assert.equal(labelFor("tail -c 100 f"), "tail");
  assert.equal(labelFor("tail -f x"), "tail -f");
  assert.equal(labelFor("tail -F x"), "tail -f");
  assert.equal(labelFor("tail --follow=name x"), "tail -f");
  assert.equal(labelFor("tail -n 50 -f x"), "tail -f");
  assert.equal(labelFor("npm test | tail -5"), "npm test");
  assert.equal(labelFor("npm test 2>&1 | tail -f log"), "npm test");
  assert.notEqual(labelFor("tail -n 20 f"), labelFor("tail -f f"));
});

test("PreToolUse: a slow history of tail -f does not block a plain tail -n", () => {
  const { dir } = project();
  installHooks(dir);
  seed(dir, "tail -f", [180, 180, 180]);
  assert.equal(fireClean(dir, "PreToolUse", bash("tail -n 20 f")).code, 0);
  assert.equal(fireClean(dir, "PreToolUse", bash("tail -f f")).code, 2);
});
