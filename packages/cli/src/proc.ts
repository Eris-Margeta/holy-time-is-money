// Process-tree CPU sampling. Linux reads /proc; other Unix systems ask ps(1).
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  /** Session id; 0 when the platform does not report it. */
  sid: number;
  /** CPU seconds used so far (on Linux this includes reaped children). */
  cpu: number;
}
export type ProcTable = Map<number, Proc>;

// USER_HZ. The kernel reports ticks to user space at 100 per second on every
// mainstream Linux architecture, independent of the kernel's internal HZ.
const TICKS_PER_SECOND = 100;

/** Parse one /proc/<pid>/stat line. The command name may contain spaces and parentheses. */
export function parseStat(pid: number, text: string): Proc | null {
  const close = text.lastIndexOf(")");
  if (close < 0) return null;
  const f = text.slice(close + 2).trim().split(/\s+/);
  if (f.length < 15) return null;
  const n = (i: number): number => Number(f[i]);
  // After the name: state ppid pgrp session ... utime(11) stime(12) cutime(13) cstime(14)
  const ticks = n(11) + n(12) + Math.max(0, n(13)) + Math.max(0, n(14));
  if (!Number.isFinite(ticks)) return null;
  return { pid, ppid: n(1), pgid: n(2), sid: n(3), cpu: ticks / TICKS_PER_SECOND };
}

/** "1-02:03:04", "02:03:04", "3:04.56" -> seconds. */
export function parseCpuTime(text: string): number {
  let days = 0;
  let rest = text.trim();
  const dash = rest.indexOf("-");
  if (dash > 0) {
    days = Number(rest.slice(0, dash));
    rest = rest.slice(dash + 1);
  }
  let sec = 0;
  for (const part of rest.split(":")) sec = sec * 60 + Number(part);
  return days * 86400 + sec;
}

/** Parse the output of `ps -A -o pid=,ppid=,pgid=,time=`. */
export function parsePs(text: string): ProcTable {
  const table: ProcTable = new Map();
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4) continue;
    const pid = Number(f[0]);
    const cpu = parseCpuTime(f[3]!);
    if (!Number.isInteger(pid) || !Number.isFinite(cpu)) continue;
    table.set(pid, { pid, ppid: Number(f[1]), pgid: Number(f[2]), sid: 0, cpu });
  }
  return table;
}

export function readProcTable(): ProcTable {
  if (process.platform === "linux") {
    const table: ProcTable = new Map();
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const p = parseStat(Number(name), readFileSync(`/proc/${name}/stat`, "utf8"));
        if (p) table.set(p.pid, p);
      } catch {
        // The process ended between readdir and read.
      }
    }
    return table;
  }
  try {
    return parsePs(execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,time="], { encoding: "utf8" }));
  } catch {
    return new Map();
  }
}

/**
 * Every process that belongs to the command started as `root`: its descendants
 * by parent pid, plus anything still in its session or process group. The
 * second part keeps double-forked children (reparented to init) in view.
 */
export function members(table: ProcTable, root: number): Proc[] {
  const kids = new Map<number, number[]>();
  for (const p of table.values()) {
    const list = kids.get(p.ppid);
    if (list) list.push(p.pid);
    else kids.set(p.ppid, [p.pid]);
  }
  const seen = new Set<number>();
  const todo = [root];
  for (const p of table.values()) if (p.sid === root || p.pgid === root) todo.push(p.pid);
  while (todo.length > 0) {
    const pid = todo.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const k of kids.get(pid) ?? []) todo.push(k);
  }
  const out: Proc[] = [];
  for (const pid of seen) {
    const p = table.get(pid);
    if (p) out.push(p);
  }
  return out;
}

/** CPU seconds used between two samples. A pid that is new counts in full. */
export function cpuDelta(prev: Map<number, number>, now: Map<number, number>): number {
  let d = 0;
  for (const [pid, cpu] of now) {
    const before = prev.get(pid);
    d += before === undefined ? cpu : Math.max(0, cpu - before);
  }
  return d;
}

export function cpuByPid(procs: Proc[]): Map<number, number> {
  return new Map(procs.map((p) => [p.pid, p.cpu]));
}
