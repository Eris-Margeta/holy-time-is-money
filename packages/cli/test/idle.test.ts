import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { verifyHandoverText } from "../src/hookRuntime.js";
import { cli, put, tmp } from "./helpers.js";

// The idle files must be the project's own in these tests.
delete process.env["HTIM_STEPS"];
delete process.env["HTIM_SPEEDUPS"];

const iso = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;

/** A project with resources declared (name, kind, probe, cost, grace). */
function project(rows: string[][]): string {
  const dir = tmp("htim-idle-");
  put(dir, ".htim/resources.tsv", "# name\tkind\tprobe\tcost_per_hour\tgrace_min\n" + rows.map((r) => r.join("\t")).join("\n") + "\n");
  return dir;
}

/** Earlier samples in .htim/idle.tsv: [msAgo, resource, state, reason?]. */
function samples(dir: string, rows: [number, string, string, string?][]): void {
  put(dir, ".htim/idle.tsv", "# time\tresource\tstate\tdetail\treason\n" + rows.map(([ago, r, s, why]) => `${iso(ago)}\t${r}\t${s}\t\t${why ?? ""}`).join("\n") + "\n");
}

const lines = (dir: string, file: string): string[][] =>
  readFileSync(join(dir, ".htim", file), "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split("\t"));

test("idle check: busy, idle, and unknown (bad exit, bad output, timeout) never counted as busy", () => {
  const dir = project([
    ["ci", "runner", "echo busy 2 jobs"],
    ["mac", "build-host", "echo idle no jobs queued"],
    ["broken", "x", "echo busy; exit 3"],
    ["chatty", "x", "echo running"],
    ["hung", "x", "sleep 30"],
  ]);
  const t0 = Date.now();
  const r = cli(["idle", "check", "--timeout", "1s", "--dir", dir]);
  assert.ok(Date.now() - t0 < 15_000, "a hung probe is bounded");
  assert.equal(r.code, 0, r.stderr);
  const got = Object.fromEntries(lines(dir, "idle.tsv").map((f) => [f[1], f[2]]));
  assert.deepEqual(got, { ci: "busy", mac: "idle", broken: "unknown", chatty: "unknown", hung: "unknown" });
  const rows = lines(dir, "idle.tsv");
  assert.equal(rows.find((f) => f[1] === "ci")![3], "2 jobs");
  assert.match(rows.find((f) => f[1] === "broken")![3]!, /exit 3/);
  assert.match(rows.find((f) => f[1] === "hung")![3]!, /timeout/);
  assert.match(r.stdout, /unknown\s+hung/);
});

test("idle check --strict: exits 1 only for unexplained idle past grace", () => {
  const dir = project([
    ["mac", "build-host", "echo idle", "12", "15"],
    ["fresh", "build-host", "echo idle", "", "15"],
    ["ci", "runner", "echo busy"],
    ["ghost", "x", "exit 1"],
  ]);
  samples(dir, [
    [40 * MIN, "mac", "idle"],
    [5 * MIN, "fresh", "idle"],
    [40 * MIN, "ci", "idle"],
    [40 * MIN, "ghost", "unknown"],
  ]);
  const loose = cli(["idle", "check", "--dir", dir]);
  assert.equal(loose.code, 0, "without --strict it only reports");
  const r = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r.code, 1);
  const flagged = r.stdout.split("\n").filter((l) => l.startsWith("IDLE-NO-REASON"));
  assert.equal(flagged.length, 1, r.stdout);
  assert.match(flagged[0]!, /^IDLE-NO-REASON mac 4\dm -> use it or: htim idle reason mac "<why not needed>" --until <dur>$/);
});

test("a busy sample ends the idle streak; resource grace wins over --grace", () => {
  const dir = project([
    ["a", "x", "echo idle"],
    ["b", "x", "echo idle", "", "60"],
  ]);
  samples(dir, [
    [50 * MIN, "a", "idle"],
    [3 * MIN, "a", "busy"],
    [50 * MIN, "b", "idle"],
  ]);
  assert.equal(cli(["idle", "check", "--strict", "--dir", dir]).code, 0, "a: streak 0 min, b: 50 min < own grace 60");
  const r = cli(["idle", "check", "--strict", "--grace", "1", "--dir", dir]);
  assert.equal(r.code, 0, "--grace does not override the resource's own grace; a is still under 1 min: " + r.stdout);
  samples(dir, [[50 * MIN, "a", "idle"]]);
  const r2 = cli(["idle", "check", "--strict", "--grace", "30", "--dir", dir]);
  assert.equal(r2.code, 1);
  assert.match(r2.stdout, /IDLE-NO-REASON a 50m/);
});

test("idle reason: required, explains idle until it expires; reasons lists expired ones", () => {
  const dir = project([["mac", "build-host", "echo idle", "", "10"]]);
  samples(dir, [[30 * MIN, "mac", "idle"]]);
  assert.equal(cli(["idle", "reason", "mac", "--dir", dir]).code, 125, "reason text required");
  assert.equal(cli(["idle", "reason", "mac", "short", "--dir", dir]).code, 125, "at least 10 chars");
  assert.equal(cli(["idle", "reason", "nosuch", "no queue for it today", "--dir", dir]).code, 125, "only declared resources");
  const ok = cli(["idle", "reason", "mac", "no iOS work queued until the release", "--until", "1h", "--dir", dir]);
  assert.equal(ok.code, 0, ok.stderr);
  const r = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(lines(dir, "idle.tsv").at(-1)![4], "no iOS work queued until the release");

  // An expired reason stops counting.
  put(dir, ".htim/idle-reasons.tsv", `# time\tresource\tuntil\treason\n${iso(3 * HOUR)}\tmac\t${iso(HOUR)}\tnothing to build this morning\n`);
  const r2 = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r2.code, 1);
  assert.match(r2.stdout, /IDLE-NO-REASON mac/);
  const list = cli(["idle", "reasons", "--dir", dir]);
  assert.equal(list.code, 0);
  assert.match(list.stdout, /expired.*mac.*nothing to build this morning/);
});

test("idle report: busy %, explained/unexplained idle hours, cost of unexplained idle", () => {
  const dir = project([
    ["mac", "build-host", "echo idle", "10"],
    ["ci", "runner", "echo busy"],
  ]);
  samples(dir, [
    [4 * HOUR, "mac", "busy"],
    [3 * HOUR, "mac", "idle", "waiting for the release branch"],
    [2 * HOUR, "mac", "idle"],
    [HOUR, "mac", "idle"],
    [4 * HOUR, "ci", "busy"],
    [2 * HOUR, "ci", "busy"],
  ]);
  const r = cli(["idle", "report", "--since", "5h", "--dir", dir]);
  assert.equal(r.code, 0, r.stderr);
  const mac = r.stdout.split("\n").find((l) => /\bmac\b/.test(l))!;
  assert.match(mac, /busy 25%/);
  assert.match(mac, /explained 1\.0 h/);
  assert.match(mac, /unexplained 2\.0 h/);
  assert.match(mac, /cost 20\.00/);
  const ci = r.stdout.split("\n").find((l) => /\bci\b/.test(l))!;
  assert.match(ci, /busy 100%/);
  assert.doesNotMatch(ci, /cost/);
});

test("handover carries the Idle resources section; SessionStart and handover carry the rule", () => {
  const dir = project([["mac", "build-host", "echo idle", "10"]]);
  samples(dir, [
    [2 * HOUR, "mac", "idle"],
    [HOUR, "mac", "idle"],
  ]);
  const out = cli(["handover", dir]);
  assert.equal(out.code, 0, out.stderr);
  assert.ok(verifyHandoverText(out.stdout).ok);
  assert.match(out.stdout, /### Idle resources\n/);
  assert.match(out.stdout, /- mac: 2\.0 h unexplained idle \(cost 20\.00\)/);
  assert.match(out.stdout, /Every resource is used unless not needed; not needed requires `htim idle reason`/);
  assert.ok(existsSync(join(dir, ".htim", "idle-handover")), "the handover time is kept");
  // Since the last handover: nothing new.
  const again = cli(["handover", dir]);
  assert.doesNotMatch(again.stdout, /- mac: /);
  assert.match(again.stdout, /none unexplained/);
});

test("idle check without resources.tsv writes the documented header and exits 0", () => {
  const dir = tmp("htim-idle-");
  const r = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /no resources declared/);
  assert.match(readFileSync(join(dir, ".htim/resources.tsv"), "utf8"), /^# name\tkind\tprobe/m);
});

test("asleep: explained, never alarms, however long (probe prints asleep <detail>)", () => {
  const dir = project([["mac", "build-host", "echo asleep no work queued", "12", "15"]]);
  samples(dir, [
    [60 * MIN, "mac", "asleep"],
    [45 * MIN, "mac", "asleep"],
    [30 * MIN, "mac", "asleep"],
    [15 * MIN, "mac", "asleep"],
  ]);
  const r = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /IDLE-NO-REASON/);
  assert.match(r.stdout, /asleep\s+mac\s+no work queued/);
  assert.deepEqual(lines(dir, "idle.tsv").at(-1)!.slice(1, 4), ["mac", "asleep", "no work queued"]);
  const rep = cli(["idle", "report", "--since", "2h", "--dir", dir]);
  assert.match(rep.stdout, /unexplained 0\.0 h/);
  assert.match(rep.stdout, /asleep 1\.\d h/);
});

test("waking from asleep: the grace starts at the first idle sample, then alarms", () => {
  const dir = project([["mac", "build-host", "echo idle", "", "15"]]);
  samples(dir, [
    [70 * MIN, "mac", "asleep"],
    [40 * MIN, "mac", "asleep"],
    [10 * MIN, "mac", "idle"],
  ]);
  assert.equal(cli(["idle", "check", "--strict", "--dir", dir]).code, 0, "10 min of real idle < grace 15");
  samples(dir, [
    [70 * MIN, "mac", "asleep"],
    [40 * MIN, "mac", "asleep"],
    [16 * MIN, "mac", "idle"],
  ]);
  const r = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /IDLE-NO-REASON mac 16m/);
});

test("asleep after idle ends the idle streak", () => {
  const dir = project([["mac", "build-host", "echo idle", "", "15"]]);
  samples(dir, [
    [60 * MIN, "mac", "idle"],
    [5 * MIN, "mac", "asleep"],
  ]);
  assert.equal(cli(["idle", "check", "--strict", "--dir", dir]).code, 0);
});

test("old idle files (busy/idle/unknown rows only) parse and alarm as before", () => {
  const dir = project([["mac", "build-host", "echo idle", "", "15"]]);
  samples(dir, [
    [90 * MIN, "mac", "busy"],
    [50 * MIN, "mac", "idle"],
    [30 * MIN, "mac", "unknown"],
  ]);
  const r = cli(["idle", "check", "--strict", "--dir", dir]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /IDLE-NO-REASON mac 50m/);
});

test("idle help and the resources header document asleep", () => {
  assert.match(cli(["idle", "--help"]).stdout, /asleep/);
  const dir = tmp("htim-idle-");
  cli(["idle", "check", "--dir", dir]);
  assert.match(readFileSync(join(dir, ".htim", "resources.tsv"), "utf8"), /asleep/);
});
