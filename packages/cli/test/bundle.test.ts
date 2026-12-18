import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cli, put, tmp } from "./helpers.js";

delete process.env["HTIM_STEPS"];
delete process.env["HTIM_SPEEDUPS"];

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

/** main + 4 --no-ff merges; merge 3 breaks ok.txt. */
function repo(): { dir: string; base: string; merges: string[] } {
  const dir = tmp("htim-bundle-");
  git(dir, "init", "-q", "-b", "main");
  put(dir, "ok.txt", "ok\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  const merges: string[] = [];
  for (let i = 1; i <= 4; i++) {
    git(dir, "checkout", "-q", "-b", `c${i}`);
    if (i === 3) put(dir, "ok.txt", "broken\n");
    else put(dir, `f${i}.txt`, `${i}\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", `change ${i}`);
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", `merge c${i}`, `c${i}`);
    merges.push(git(dir, "rev-parse", "HEAD"));
  }
  return { dir, base, merges };
}

/** The check: counts its runs in a file outside the repo, passes while ok.txt says ok. */
const check = (counter: string): string[] => ["sh", "-c", `echo run >> "${counter}"; grep -qx ok ok.txt`];
const runs = (counter: string): number => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);
const rows = (ledger: string): string[][] =>
  readFileSync(ledger, "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split("\t"));
const worktrees = (dir: string): number => git(dir, "worktree", "list").split("\n").filter(Boolean).length;

test("bundle: add, status, run (red, green, skip same tree), bisect, ledger format", () => {
  const { dir, base, merges } = repo();
  const state = tmp("htim-bundle-state-");
  const ledger = join(state, "repo.tsv");
  const counter = join(state, "count");

  // add: one row per landed change; header and columns byte for byte.
  merges.forEach((sha, i) => {
    const r = cli(["bundle", "add", "--ledger", ledger, "--card", `c${i + 1}`, "--sha", sha, "--smoke", i === 1 ? "skip" : "green"], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
  });
  assert.equal(readFileSync(ledger, "utf8").split("\n")[0], "# card\tmerge_sha\ttree\tsmoke\ttime");
  const added = rows(ledger);
  assert.equal(added.length, 4);
  assert.equal(added[0]!.length, 5);
  assert.deepEqual(added[0]!.slice(0, 4), ["c1", merges[0], git(dir, "rev-parse", `${merges[0]}^{tree}`), "green"]);
  assert.equal(added[1]![3], "skip");
  assert.match(added[0]![4]!, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d([+-]\d\d:\d\d|Z)$/);
  assert.equal(cli(["bundle", "add", "--ledger", ledger, "--card", "x", "--sha", merges[0]!, "--smoke", "maybe"], { cwd: dir }).code, 125);
  assert.equal(rows(ledger).length, 4, "a refused add writes nothing");

  let st = cli(["bundle", "status", "--ledger", ledger, "--repo", dir]);
  assert.equal(st.code, 0, st.stderr);
  assert.match(st.stdout, /^cards 4 c1,c2,c3,c4$/m);
  assert.match(st.stdout, /^red none$/m);
  assert.match(st.stdout, /^avoided 0$/m);

  // run on the red tip: .red with the tip sha, exit code of the command.
  const tip = merges[3]!;
  let r = cli(["bundle", "run", "--ledger", ledger, "--repo", dir, "--", ...check(counter)]);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(runs(counter), 1);
  const red = join(state, "repo.red");
  assert.ok(existsSync(red), ".red written");
  assert.equal(readFileSync(red, "utf8").trim().split(" ")[0], tip);
  st = cli(["bundle", "status", "--ledger", ledger, "--repo", dir]);
  assert.match(st.stdout, new RegExp(`^red ${tip} `, "m"));

  // bisect: names merge 3 in <= 3 runs and leaves no extra worktree.
  const before = runs(counter);
  const b = cli(["bundle", "bisect", "--ledger", ledger, "--repo", dir, "--good", base, "--", ...check(counter)]);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(b.stdout.trim(), `BUNDLE-CULPRIT ${merges[2]} c3`);
  const bisectRuns = runs(counter) - before;
  assert.ok(bisectRuns >= 1 && bisectRuns <= 3, `bisect ran the check ${bisectRuns} times`);
  process.stderr.write(`bisect_runs=${bisectRuns}\n`);
  assert.equal(worktrees(dir), 1, "no worktree left behind");

  // bisect with a green bad: no culprit, rc 3.
  const nb = cli(["bundle", "bisect", "--ledger", ledger, "--repo", dir, "--good", base, "--bad", merges[1]!, "--", ...check(counter)]);
  assert.equal(nb.code, 3, nb.stderr);
  assert.equal(nb.stdout.trim(), "BUNDLE-NOCULPRIT");
  assert.equal(worktrees(dir), 1);

  // run on a green tree: .green written, .red removed; the second call is skipped.
  const n0 = runs(counter);
  r = cli(["bundle", "run", "--ledger", ledger, "--repo", dir, "--rev", merges[1]!, "--", ...check(counter)]);
  assert.equal(r.code, 0, r.stderr);
  const green = join(state, "repo.green");
  assert.equal(readFileSync(green, "utf8").trim(), `${merges[1]} ${git(dir, "rev-parse", `${merges[1]}^{tree}`)}`);
  assert.ok(!existsSync(red), ".red removed by a green full run");
  r = cli(["bundle", "run", "--ledger", ledger, "--repo", dir, "--rev", merges[1]!, "--", ...check(counter)]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^BUNDLE-SKIP same tree/m);
  assert.equal(runs(counter) - n0, 1, "the same green tree runs once");
  const avoided = rows(ledger).filter((f) => f[3] === "avoided");
  assert.equal(avoided.length, 1);
  assert.deepEqual(avoided[0]!.slice(0, 3), ["-", merges[1], git(dir, "rev-parse", `${merges[1]}^{tree}`)]);

  st = cli(["bundle", "status", "--ledger", ledger, "--repo", dir]);
  assert.match(st.stdout, /^cards 2 c3,c4$/m, st.stdout);
  assert.match(st.stdout, /^avoided 1$/m);
  assert.match(st.stdout, /^red none$/m);
});
