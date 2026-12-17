// wait-active: a time limit that does not kill work that is still working.
//
// Up to --limit the command runs untouched. Past the limit it keeps running
// while it is ACTIVE: its process tree used CPU, a watched file changed, or it
// wrote output (stdout/stderr, passed through unchanged) within the last
// --idle seconds. It is stopped only when it has been idle that long, or when
// it reaches the hard cap.
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { cpuByPid, cpuDelta, members, readProcTable } from "./proc.js";
import { fmtDur, one, parseArgs, parseDuration, UsageError } from "./util.js";

export interface WaitOptions {
  cmd: string[];
  /** Soft limit, seconds. */
  limit: number;
  /** Past the limit: stop after this many seconds without activity. */
  idle: number;
  /** Absolute cap, seconds. */
  hard: number;
  /** Seconds between samples. */
  poll: number;
  /** Activity threshold: percent of one CPU core, averaged over one sample. */
  minCpuPct: number;
  /** Files whose growth or modification counts as activity. */
  watch: string[];
  /** Seconds between SIGTERM and SIGKILL. */
  grace: number;
  log?: (line: string) => void;
  stdio?: "inherit" | "ignore";
}

export interface WaitResult {
  /** The command's exit code; 124 when wait-active stopped it; 127 when it could not start. */
  code: number;
  killed: null | "idle" | "hard-cap";
  /** True when the command ran past the soft limit. */
  extended: boolean;
  elapsed: number;
}

function fileSignature(paths: string[]): string {
  return paths
    .map((p) => {
      try {
        const st = statSync(p);
        return `${st.size}:${st.mtimeMs}`;
      } catch {
        return "-";
      }
    })
    .join("|");
}

function signalNumber(sig: NodeJS.Signals | null): number {
  const table: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return sig ? (table[sig] ?? 1) : 1;
}

export function waitActive(o: WaitOptions): Promise<WaitResult> {
  const log = o.log ?? ((line: string) => process.stderr.write(line + "\n"));
  return new Promise((resolve) => {
    const t0 = Date.now();
    const elapsed = (): number => (Date.now() - t0) / 1000;
    // detached: the command leads its own session and process group, so the whole tree can be signalled.
    const passthrough = (o.stdio ?? "inherit") === "inherit";
    const child = spawn(o.cmd[0]!, o.cmd.slice(1), {
      stdio: passthrough ? ["inherit", "pipe", "pipe"] : o.stdio,
      detached: true,
    });
    let lastOutput = 0;
    if (passthrough) {
      // Output is activity. pipe() forwards chunks as they come and honours backpressure.
      child.stdout?.on("data", () => (lastOutput = Date.now()));
      child.stderr?.on("data", () => (lastOutput = Date.now()));
      child.stdout?.pipe(process.stdout, { end: false });
      child.stderr?.pipe(process.stderr, { end: false });
    }
    let killed: WaitResult["killed"] = null;
    let extended = false;
    let done = false;
    let finishing = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    const PIPE_DRAIN_MS = 250;

    const signalTree = (sig: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, sig);
      } catch {
        // The group is already gone.
      }
      for (const p of members(readProcTable(), pid)) {
        try {
          process.kill(p.pid, sig);
        } catch {
          // Already gone.
        }
      }
    };
    const forward = (sig: NodeJS.Signals) => (): void => signalTree(sig);
    const onInt = forward("SIGINT");
    const onTerm = forward("SIGTERM");
    const onHup = forward("SIGHUP");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    process.on("SIGHUP", onHup);

    const detachStreams = (): void => {
      if (child.stdout) {
        child.stdout.unpipe(process.stdout);
        child.stdout.destroy();
      }
      if (child.stderr) {
        child.stderr.unpipe(process.stderr);
        child.stderr.destroy();
      }
    };

    const finish = (code: number): void => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      detachStreams();
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      process.off("SIGHUP", onHup);
      resolve({ code, killed, extended, elapsed: elapsed() });
    };

    const drainAndFinish = (code: number): void => {
      if (finishing || done) return;
      finishing = true;
      if (timer) clearInterval(timer);
      const pending = [child.stdout, child.stderr].filter(
        (s): s is NonNullable<typeof s> => s !== null && !s.readableEnded && !s.destroyed,
      );
      if (pending.length === 0) {
        finish(code);
        return;
      }
      let left = pending.length;
      drainTimer = setTimeout(() => finish(code), PIPE_DRAIN_MS);
      for (const s of pending) {
        let settled = false;
        const onDone = (): void => {
          if (settled) return;
          settled = true;
          if (--left <= 0) finish(code);
        };
        s.once("end", onDone);
        s.once("close", onDone);
      }
    };

    child.on("error", (err: NodeJS.ErrnoException) => {
      log(`wait-active: cannot start ${o.cmd[0]}: ${err.code ?? err.message}`);
      finish(err.code === "EACCES" ? 126 : 127);
    });

    child.on("exit", (code, sig) => {
      if (!killed) {
        drainAndFinish(code ?? 128 + signalNumber(sig));
        return;
      }
      // We stopped it. Give the rest of the tree the grace period, then make sure.
      const pid = child.pid!;
      const deadline = Date.now() + o.grace * 1000;
      const sweep = setInterval(() => {
        const left = members(readProcTable(), pid).length;
        if (left === 0 || Date.now() >= deadline) {
          clearInterval(sweep);
          if (left > 0) signalTree("SIGKILL");
          drainAndFinish(124);
        }
      }, 100);
    });

    const stop = (why: "idle" | "hard-cap", detail: string): void => {
      killed = why;
      if (timer) clearInterval(timer);
      log(`wait-active: stopped at ${fmtDur(elapsed())}: ${detail} (limit ${fmtDur(o.limit)})`);
      signalTree("SIGTERM");
      killTimer = setTimeout(() => signalTree("SIGKILL"), o.grace * 1000);
      killTimer.unref();
    };

    if (child.pid === undefined) return; // "error" will fire.
    let prevCpu = cpuByPid(members(readProcTable(), child.pid));
    let prevFiles = fileSignature(o.watch);
    let prevAt = Date.now();
    let lastActive = Date.now();

    timer = setInterval(() => {
      if (done || killed) return;
      const now = Date.now();
      const cpuNow = cpuByPid(members(readProcTable(), child.pid!));
      const used = cpuDelta(prevCpu, cpuNow);
      const span = Math.max(0.001, (now - prevAt) / 1000);
      const files = fileSignature(o.watch);
      const cpuActive = (used / span) * 100 >= o.minCpuPct;
      const fileActive = files !== prevFiles;
      const outActive = lastOutput > prevAt;
      if (cpuActive || fileActive || outActive) lastActive = now;
      prevCpu = cpuNow;
      prevFiles = files;
      prevAt = now;

      const el = elapsed();
      if (el < o.limit) return;
      const idleFor = (now - lastActive) / 1000;
      if (el >= o.hard) {
        stop("hard-cap", `hard cap ${fmtDur(o.hard)} reached while still active`);
      } else if (idleFor >= o.idle) {
        stop("idle", `no activity for ${fmtDur(idleFor)}`);
      } else if (!extended) {
        extended = true;
        const what = cpuActive
          ? `CPU ${used.toFixed(1)}s in the last ${fmtDur(span)}`
          : fileActive
            ? "a watched file changed"
            : outActive
              ? `output in the last ${fmtDur(span)}`
              : `last activity ${fmtDur(idleFor)} ago`;
        log(`wait-active: limit ${fmtDur(o.limit)} passed, not idle (${what}); extending, hard cap ${fmtDur(o.hard)}`);
      }
    }, o.poll * 1000);
  });
}

export const WAIT_HELP = `Usage: holy-time-is-money wait-active --limit <dur> [options] -- <command> [args...]

Run a command under a soft time limit. Up to the limit nothing happens. Past
the limit the command keeps running while it is active (its process tree is
using CPU, a watched file is changing, or it prints output). It is stopped
when it has been idle for --idle, or when it reaches the hard cap.

Options:
  --limit <dur>      soft limit (required): 900, 900s, 15m, 1h
  --idle <dur>       past the limit, stop after this long without activity
                     (activity = CPU, a watched file change, or output)
                     (default 5m, never more than the limit)
  --hard <dur>       absolute cap (default: 4 x limit)
  --hard-mult <n>    absolute cap as a multiple of the limit (default 4)
  --watch <file>     count growth or modification of this file as activity
                     (repeatable; use it for a log the command writes)
  --min-cpu <pct>    activity threshold, percent of one core (default 3)
  --poll <dur>       sampling interval (default: idle/4, between 0.2s and 15s)
  --grace <dur>      time between SIGTERM and SIGKILL (default 5s)
  --summary          print one line at the end: rc and wall time

Exit code: the command's own; 124 when wait-active stopped it; 125 for a usage
error; 126/127 when the command cannot be started. Linux and macOS.

A process that spins at 100% CPU forever is "active". The hard cap is what
bounds it; keep the cap.`;

export function parseWaitArgs(argv: string[]): WaitOptions & { summary: boolean } {
  const p = parseArgs(argv, {
    flags: ["--summary"],
    values: ["--limit", "--idle", "--hard", "--hard-mult", "--watch", "--min-cpu", "--poll", "--grace"],
  });
  if (p.positionals.length > 0) throw new UsageError(`unexpected argument "${p.positionals[0]}" (put the command after --)`);
  if (p.command.length === 0) throw new UsageError("no command given (put it after --)");
  const limitText = one(p, "--limit");
  if (limitText === undefined) throw new UsageError("--limit is required");
  const limit = parseDuration(limitText);
  if (limit <= 0) throw new UsageError("--limit must be greater than 0");
  const idle = Math.min(limit, parseDuration(one(p, "--idle") ?? "5m"));
  const mult = Number(one(p, "--hard-mult") ?? "4");
  if (!Number.isFinite(mult) || mult < 1) throw new UsageError("--hard-mult must be a number >= 1");
  const hardText = one(p, "--hard");
  const hard = hardText !== undefined ? parseDuration(hardText) : limit * mult;
  if (hard < limit) throw new UsageError("--hard must not be below --limit");
  const pollText = one(p, "--poll");
  const poll = pollText !== undefined ? parseDuration(pollText) : Math.min(15, Math.max(0.2, idle / 4));
  if (poll <= 0) throw new UsageError("--poll must be greater than 0");
  const minCpuPct = Number(one(p, "--min-cpu") ?? "3");
  if (!Number.isFinite(minCpuPct) || minCpuPct < 0) throw new UsageError("--min-cpu must be a number >= 0");
  return {
    cmd: p.command,
    limit,
    idle,
    hard,
    poll,
    minCpuPct,
    watch: p.values.get("--watch") ?? [],
    grace: parseDuration(one(p, "--grace") ?? "5s"),
    summary: p.flags.has("--summary"),
  };
}

export async function waitActiveCommand(argv: string[]): Promise<number> {
  if (process.platform === "win32") {
    process.stderr.write("wait-active: not supported on Windows (needs POSIX process groups)\n");
    return 125;
  }
  const o = parseWaitArgs(argv);
  const r = await waitActive(o);
  if (o.summary) {
    const verdict = r.killed ? `STOPPED (${r.killed})` : r.code === 0 ? "OK" : "NOT OK";
    process.stderr.write(`wait-active: ${verdict} rc=${r.code} wall=${fmtDur(r.elapsed)}${r.extended ? " extended=yes" : ""}\n`);
  }
  return r.code;
}
