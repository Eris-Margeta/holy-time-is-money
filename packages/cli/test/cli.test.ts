import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { upsertSection } from "../src/init.js";
import { gitInputKey, parseLedger } from "../src/ledger.js";
import { fmtDur, parseDuration, UsageError } from "../src/util.js";
import { waitFile } from "../src/waitFile.js";
import { cli, put, tmp } from "./helpers.js";

test("--help, --version, unknown command", () => {
  const help = cli(["--help"]);
  assert.equal(help.code, 0);
  for (const word of ["audit", "wait-active", "cache-doctor", "time", "wait-file", "init", "idle", "bundle"]) assert.match(help.stdout, new RegExp(word));
  assert.equal(cli([]).stdout, help.stdout, "no arguments prints help");
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(cli(["--version"]).stdout.trim(), pkg.version);
  const bad = cli(["frobnicate"]);
  assert.equal(bad.code, 125);
  assert.match(bad.stderr, /unknown command/);
});

test("every command has its own --help, and --help after -- belongs to the wrapped command", () => {
  for (const c of ["audit", "wait-active", "cache-doctor", "time", "wait-file", "init", "idle", "bundle"]) {
    const r = cli([c, "--help"]);
    assert.equal(r.code, 0, c);
    assert.match(r.stdout, new RegExp(`Usage: holy-time-is-money ${c}`));
  }
  const dir = tmp();
  const r = cli(["time", "--label", "x", "--ledger", join(dir, "l.tsv"), "--", process.execPath, "-e", "console.log(process.argv[1])", "--", "--help"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "--help");
});

test("durations", () => {
  assert.equal(parseDuration("90"), 90);
  assert.equal(parseDuration("15m"), 900);
  assert.equal(parseDuration("1.5h"), 5400);
  assert.equal(parseDuration("500ms"), 0.5);
  assert.throws(() => parseDuration("soon"), UsageError);
  assert.equal(fmtDur(0.42), "0.4s");
  assert.equal(fmtDur(41), "41s");
  assert.equal(fmtDur(245), "4m 05s");
  assert.equal(fmtDur(8280), "2.3 h");
});

test("time: appends one ledger line per run and passes the exit code through", () => {
  const dir = tmp();
  const ledger = join(dir, "sub", "ledger.tsv");
  const ok = cli(["time", "--label", "unit", "--key", "k1", "--ledger", ledger, "--", process.execPath, "-e", "console.log('out')"]);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /out/);
  const bad = cli(["time", "--label", "unit", "--key", "k1", "--ledger", ledger, "--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(bad.code, 3);
  const text = readFileSync(ledger, "utf8");
  assert.ok(text.startsWith("# time\tlabel\tinput-key\tseconds\texit-code\n"));
  const runs = parseLedger(text);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map((r) => [r.label, r.key, r.rc]), [["unit", "k1", 0], ["unit", "k1", 3]]);
  assert.ok(runs[0]!.seconds >= 0 && runs[0]!.seconds < 30);
  assert.equal(cli(["time", "--", "true"]).code, 125, "--label is required");
});

test("time --quiet: one line, the log in a file, the tail only on failure", () => {
  const dir = tmp();
  const noisy = "for (let i = 1; i <= 500; i++) console.log('line ' + i); console.error('boom at the end'); process.exit(process.env.FAIL ? 2 : 0)";
  const ok = cli(["time", "--quiet", "--label", "noisy build", "--key", "k", "--", process.execPath, "-e", noisy], { cwd: dir });
  assert.equal(ok.code, 0);
  const lines = ok.stdout.trim().split("\n");
  assert.equal(lines.length, 1, "a green run is exactly one line");
  const m = /^OK noisy build rc=0 wall=\S+ log=(\S+)$/.exec(lines[0]!);
  assert.ok(m, lines[0]);
  assert.equal(readFileSync(join(dir, m[1]!), "utf8").split("\n").length, 502);

  const bad = cli(["time", "--quiet", "--tail", "3", "--label", "noisy build", "--key", "k", "--", process.execPath, "-e", noisy], { cwd: dir, env: { FAIL: "1" } });
  assert.equal(bad.code, 2);
  const out = bad.stdout.trim().split("\n");
  assert.match(out[0]!, /^NOT OK noisy build rc=2 wall=/);
  assert.equal(out.length, 4, "the verdict plus the last 3 lines");
  assert.match(out[3]!, /boom at the end/);
  assert.equal(parseLedger(readFileSync(join(dir, ".htim", "ledger.tsv"), "utf8")).length, 2);
});

test("the default input key is the git tree id when clean, and the ledger does not make the tree dirty", () => {
  const dir = tmp();
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(gitInputKey(dir), "-", "not a repository");
  git("init", "-q");
  put(dir, "a.txt", "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "first");
  const k1 = gitInputKey(dir);
  assert.match(k1, /^tree:[0-9a-f]{16}$/);
  put(dir, ".htim/ledger.tsv", "x\n");
  assert.equal(gitInputKey(dir), k1, ".htim/ is not an input");
  git("commit", "-q", "--amend", "-m", "same tree, new message");
  assert.equal(gitInputKey(dir), k1, "same tree, same key");
  put(dir, "a.txt", "two\n");
  assert.equal(gitInputKey(dir), "dirty");
});

test("wait-file: returns when the file changes, not when the timeout ends", async () => {
  const dir = tmp();
  const state = join(dir, "state.txt");
  writeFileSync(state, "queued\n");
  setTimeout(() => appendFileSync(state, "done\n"), 300);
  const r = await waitFile([state], 20, 0.05);
  assert.equal(r.changed, state);
  assert.ok(r.elapsed >= 0.25 && r.elapsed < 5, `returned after ${r.elapsed}s`);

  const created = join(dir, "result.json");
  setTimeout(() => writeFileSync(created, "{}"), 200);
  const c = await waitFile([state, created], 20, 0.05);
  assert.equal(c.changed, created, "a file that appears is a change");

  const none = await waitFile([state], 0.3, 0.05);
  assert.equal(none.changed, null);
});

test("CLI: wait-file exit codes", () => {
  const dir = tmp();
  const state = put(dir, "state", "x");
  const t = cli(["wait-file", state, "--timeout", "0.3", "--poll", "0.1"]);
  assert.equal(t.code, 124);
  assert.match(t.stdout, /^timeout after/);
  const e = cli(["wait-file", state, "--exists", "--timeout", "5"]);
  assert.equal(e.code, 0);
  assert.match(e.stdout, /^changed .* after 0\.0s/);
  assert.equal(cli(["wait-file"]).code, 125);
});

test("init: writes the skill, the AGENTS.md section and .gitignore; a second run changes nothing", () => {
  const dir = tmp();
  put(dir, "AGENTS.md", "# Agents\n\nExisting rules stay.\n");
  put(dir, ".gitignore", "node_modules/");
  const first = cli(["init", dir]);
  assert.equal(first.code, 0);
  const skill = readFileSync(join(dir, ".claude/skills/holy-time-is-money/SKILL.md"), "utf8");
  assert.match(skill, /^---\nname: holy-time-is-money\n/);
  const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
  assert.match(agents, /Existing rules stay\./);
  assert.match(agents, /<!-- holy-time-is-money:start -->[\s\S]*One failing test first[\s\S]*<!-- holy-time-is-money:end -->/);
  assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), "node_modules/\n.htim/\n");

  const second = cli(["init", dir]);
  assert.doesNotMatch(second.stdout, /^wrote/m);
  assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), agents);

  const other = tmp();
  cli(["init", other, "--no-agents", "--skill-dir", "skills/htim"]);
  assert.ok(existsSync(join(other, "skills/htim/SKILL.md")));
  assert.equal(existsSync(join(other, "AGENTS.md")), false);
  assert.match(cli(["init", "--print-prompt"]).stdout, /Measure\./);
});

test("init: the marked section is replaced in place", () => {
  const once = upsertSection("# A\n", "v1");
  assert.equal(once, "# A\n\n<!-- holy-time-is-money:start -->\nv1\n<!-- holy-time-is-money:end -->\n");
  const twice = upsertSection(once + "\n## After\n", "v2");
  assert.equal(twice, "# A\n\n<!-- holy-time-is-money:start -->\nv2\n<!-- holy-time-is-money:end -->\n\n## After\n");
  assert.equal(upsertSection("", "v1"), "<!-- holy-time-is-money:start -->\nv1\n<!-- holy-time-is-money:end -->\n");
});

test("the packaged skill templates match the skill/ directory", () => {
  for (const f of ["SKILL.md", "AGENTS-section.md", "PROMPT.md"]) {
    const source = new URL(`../../../../skill/${f}`, import.meta.url);
    if (!existsSync(source)) continue; // installed from the tarball: there is no repository around it
    assert.equal(readFileSync(new URL(`../../templates/${f}`, import.meta.url), "utf8"), readFileSync(source, "utf8"), f);
  }
});
