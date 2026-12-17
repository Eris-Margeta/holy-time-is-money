import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cpuDelta, members, parseCpuTime, parsePs, parseStat, readProcTable } from "../src/proc.js";
import { parseWaitArgs, waitActive, type WaitOptions } from "../src/waitActive.js";
import { UsageError } from "../src/util.js";
import { BUSY, cli, idle, tmp } from "./helpers.js";

const base = (over: Partial<WaitOptions>): WaitOptions => ({
  cmd: idle(30),
  limit: 1,
  idle: 1,
  hard: 4,
  poll: 0.2,
  minCpuPct: 3,
  watch: [],
  grace: 1,
  stdio: "ignore",
  log: () => {},
  ...over,
});

test("a command that finishes before the limit returns its own exit code", async () => {
  const ok = await waitActive(base({ cmd: [process.execPath, "-e", "process.exit(0)"] }));
  assert.equal(ok.code, 0);
  assert.equal(ok.killed, null);
  assert.equal(ok.extended, false);
  const seven = await waitActive(base({ cmd: [process.execPath, "-e", "process.exit(7)"] }));
  assert.equal(seven.code, 7);
});

test("an idle command is stopped at the limit with exit code 124", async () => {
  const logs: string[] = [];
  const r = await waitActive(base({ cmd: idle(30), limit: 1, idle: 1, hard: 10, log: (l) => logs.push(l) }));
  assert.equal(r.code, 124);
  assert.equal(r.killed, "idle");
  assert.ok(r.elapsed >= 1 && r.elapsed < 4, `stopped at ${r.elapsed}s, expected close to 1s`);
  assert.match(logs.join("\n"), /stopped at .*no activity/);
});

test("a busy command runs past the limit and is stopped at the hard cap", async () => {
  const logs: string[] = [];
  const r = await waitActive(base({ cmd: BUSY, limit: 1, idle: 1, hard: 3, log: (l) => logs.push(l) }));
  assert.equal(r.code, 124);
  assert.equal(r.killed, "hard-cap");
  assert.equal(r.extended, true);
  assert.ok(r.elapsed >= 3 && r.elapsed < 6, `stopped at ${r.elapsed}s, expected close to 3s`);
  assert.equal(logs.filter((l) => /extending/.test(l)).length, 1, "the extension is logged once");
  assert.match(logs.join("\n"), /hard cap/);
});

test("a busy command that finishes after the limit is not killed", async () => {
  // Burns CPU for about 2.5 s; the limit is 1 s.
  const burn = [process.execPath, "-e", "const t=Date.now(); while(Date.now()-t<2500){}; process.exit(5)"];
  const r = await waitActive(base({ cmd: burn, limit: 1, idle: 1, hard: 20 }));
  assert.equal(r.code, 5, "the command's own exit code comes through");
  assert.equal(r.killed, null);
  assert.equal(r.extended, true);
});

test("CPU used by a child process counts as activity of the tree", async () => {
  // The parent sleeps; only its child burns CPU.
  const script = `const {spawn}=require("child_process"); spawn(process.execPath,["-e","for(;;){}"],{stdio:"ignore"}); setTimeout(()=>{}, 30000)`;
  const r = await waitActive(base({ cmd: [process.execPath, "-e", script], limit: 1, idle: 1, hard: 3 }));
  assert.equal(r.killed, "hard-cap", "the busy child keeps the tree active until the hard cap");
});

test("the whole tree is stopped, not only the root", async () => {
  const dir = tmp();
  const pidFile = join(dir, "child.pid");
  const script = `const {spawn}=require("child_process"); const c=spawn(process.execPath,["-e","setTimeout(()=>{}, 30000)"],{stdio:"ignore"}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(()=>{}, 30000)`;
  const r = await waitActive(base({ cmd: [process.execPath, "-e", script], limit: 1, idle: 1, hard: 10 }));
  assert.equal(r.code, 124);
  const childPid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(childPid > 0);
  assert.equal(readProcTable().has(childPid), false, "the grandchild is gone too");
});

test("growth of a watched file counts as activity", async () => {
  const dir = tmp();
  const log = join(dir, "out.log");
  writeFileSync(log, "");
  // Appends a line every 200 ms and uses almost no CPU.
  const script = `const fs=require("fs"); setInterval(()=>fs.appendFileSync(${JSON.stringify(log)}, "tick\\n"), 200)`;
  const watched = await waitActive(base({ cmd: [process.execPath, "-e", script], limit: 1, idle: 1, hard: 3, minCpuPct: 50, watch: [log] }));
  assert.equal(watched.killed, "hard-cap", "with --watch the writer is active until the hard cap");
  const unwatched = await waitActive(base({ cmd: [process.execPath, "-e", script], limit: 1, idle: 1, hard: 3, minCpuPct: 50 }));
  assert.equal(unwatched.killed, "idle", "without --watch the same writer looks idle");
});

test("a command that cannot be started gives 127", async () => {
  const r = await waitActive(base({ cmd: ["/no/such/command-htim"] }));
  assert.equal(r.code, 127);
});

test("argument parsing: defaults, caps and errors", () => {
  const o = parseWaitArgs(["--limit", "15m", "--", "make", "test"]);
  assert.equal(o.limit, 900);
  assert.equal(o.idle, 300);
  assert.equal(o.hard, 3600);
  assert.equal(o.poll, 15);
  assert.deepEqual(o.cmd, ["make", "test"]);
  // idle is never longer than the limit: an always-idle command dies at the limit.
  assert.equal(parseWaitArgs(["--limit", "60", "--", "x"]).idle, 60);
  assert.equal(parseWaitArgs(["--limit=10m", "--hard-mult", "2", "--", "x"]).hard, 1200);
  assert.equal(parseWaitArgs(["--limit", "10m", "--hard", "1h", "--", "x"]).hard, 3600);
  // Options after "--" belong to the command.
  assert.deepEqual(parseWaitArgs(["--limit", "5", "--", "cmd", "--limit", "9"]).cmd, ["cmd", "--limit", "9"]);
  assert.throws(() => parseWaitArgs(["--", "x"]), UsageError);
  assert.throws(() => parseWaitArgs(["--limit", "10"]), UsageError);
  assert.throws(() => parseWaitArgs(["--limit", "10", "--hard", "5", "--", "x"]), UsageError);
  assert.throws(() => parseWaitArgs(["--limit", "soon", "--", "x"]), UsageError);
});

test("CLI: wait-active passes output through and reports with --summary", () => {
  const ok = cli(["wait-active", "--limit", "20", "--summary", "--", process.execPath, "-e", "console.log('hello')"]);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /hello/);
  assert.match(ok.stderr, /wait-active: OK rc=0 wall=/);
  const killed = cli(["wait-active", "--limit", "1", "--idle", "1", "--grace", "1", "--", ...idle(30)]);
  assert.equal(killed.code, 124);
  assert.match(killed.stderr, /stopped at/);
  assert.ok(killed.seconds < 8);
  const usage = cli(["wait-active", "--", "true"]);
  assert.equal(usage.code, 125);
  assert.match(usage.stderr, /--limit is required/);
});

test("a watched log written by the command keeps a quiet step alive (CLI)", () => {
  const dir = tmp();
  const log = join(dir, "step.log");
  const script = `const fs=require("fs"); let n=0; const t=setInterval(()=>{fs.appendFileSync(${JSON.stringify(log)}, "line\\n"); if(++n>=20){clearInterval(t)}}, 200)`;
  const r = cli(["wait-active", "--limit", "1", "--idle", "2", "--hard", "10", "--min-cpu", "50", "--watch", log, "--", process.execPath, "-e", script]);
  assert.equal(r.code, 0, "finished on its own after about 4 s, past the 1 s limit and the 2 s idle window (without the log it would be stopped at about 3 s)");
  assert.ok(existsSync(log));
});

test("proc: /proc stat parsing survives spaces and parentheses in the name", () => {
  const line = "4242 (my (odd) name) S 1 4242 4242 0 -1 4194560 100 0 0 0 150 50 20 5 20 0 1 0 100 1000 10 18446744073709551615";
  const p = parseStat(4242, line);
  assert.ok(p);
  assert.equal(p.ppid, 1);
  assert.equal(p.pgid, 4242);
  assert.equal(p.sid, 4242);
  assert.equal(p.cpu, 2.25, "utime 150 + stime 50 + cutime 20 + cstime 5 ticks = 2.25 s");
  assert.equal(parseStat(1, "garbage"), null);
});

test("proc: ps output and cpu time formats", () => {
  assert.equal(parseCpuTime("0:01.50"), 1.5);
  assert.equal(parseCpuTime("00:02:03"), 123);
  assert.equal(parseCpuTime("1-00:00:01"), 86401);
  const t = parsePs("  10     1    10   0:00.10\n  11    10    10   0:02.00\n  12     1    12   0:09.00\n");
  assert.equal(t.size, 3);
  const m = members(t, 10).map((p) => p.pid).sort();
  assert.deepEqual(m, [10, 11]);
});

test("proc: members follows parents and keeps reparented group members", () => {
  const t = new Map([
    [100, { pid: 100, ppid: 1, pgid: 100, sid: 100, cpu: 1 }],
    [101, { pid: 101, ppid: 100, pgid: 100, sid: 100, cpu: 1 }],
    [102, { pid: 102, ppid: 101, pgid: 102, sid: 0, cpu: 1 }], // own group, still a descendant
    [103, { pid: 103, ppid: 1, pgid: 100, sid: 100, cpu: 1 }], // double-forked: parent is init, session kept
    [200, { pid: 200, ppid: 1, pgid: 200, sid: 200, cpu: 1 }], // unrelated
  ]);
  assert.deepEqual(members(t, 100).map((p) => p.pid).sort(), [100, 101, 102, 103]);
});

test("proc: cpuDelta counts new pids in full and ignores vanished ones", () => {
  const prev = new Map([[1, 5], [2, 1]]);
  const now = new Map([[1, 5.5], [3, 0.25]]);
  assert.equal(cpuDelta(prev, now), 0.75);
});

test("output counts as activity: a quiet child that prints every second outlives the idle window (CLI)", () => {
  const talker = [process.execPath, "-e", "let n=0;const t=setInterval(()=>{console.log('tick '+(++n));if(n==6){clearInterval(t);process.exit(3)}},1000)"];
  const r = cli(["wait-active", "--limit", "1s", "--idle", "2s", "--hard", "30s", "--summary", "--", ...talker]);
  assert.equal(r.code, 3, r.stderr);
  assert.ok(r.seconds >= 5.5, `ran ${r.seconds}s`);
  assert.match(r.stderr, /not idle/);
});

test("a silent sleeping child is still stopped as idle (CLI)", () => {
  const r = cli(["wait-active", "--limit", "1s", "--idle", "1s", "--hard", "30s", "--", ...idle(30)]);
  assert.equal(r.code, 124, r.stderr);
  assert.match(r.stderr, /no activity/);
});

test("output is passed through byte-identical, stdout and stderr (CLI)", () => {
  const src = "process.stdout.write('a\\0b\\xff partial');process.stderr.write('err1\\n');process.stdout.write(Buffer.from([1,2,3,10,13]));process.stdout.write('x'.repeat(300000))";
  const r = cli(["wait-active", "--limit", "10s", "--", process.execPath, "-e", src]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "a\0bÿ partial" + "\x01\x02\x03\n\r" + "x".repeat(300000));
  assert.equal(r.stderr, "err1\n");
});

test("exited child with background descendant holding stdout/stderr does not hang (CLI)", () => {
  const r = cli(["wait-active", "--limit", "1s", "--hard", "3s", "--", "bash", "-c", "sleep 20 & echo hi; exit 7"]);
  assert.equal(r.code, 7, r.stderr);
  assert.ok(r.seconds < 3, `took ${r.seconds}s, expected < 3s`);
  assert.match(r.stdout, /^hi\n$/);
});

test("hard-cap kill does not hang when a detached descendant keeps stdout/stderr open (CLI)", () => {
  const dir = tmp();
  const pidFile = join(dir, "detached.pid");
  const script = `const {spawn}=require("child_process"); const c=spawn(process.execPath,["-e","setTimeout(()=>{},20000)"],{detached:true,stdio:["ignore",1,2]}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref(); setInterval(()=>console.log("tick"), 200);`;
  try {
    const r = cli(["wait-active", "--limit", "1s", "--idle", "1s", "--hard", "2s", "--grace", "1s", "--", process.execPath, "-e", script]);
    assert.equal(r.code, 124, r.stderr);
    assert.ok(r.seconds < 6, `took ${r.seconds}s, expected < 6s (hard cap 2s)`);
    assert.match(r.stderr, /hard cap/);
  } finally {
    try {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
});
