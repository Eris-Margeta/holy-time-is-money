#!/usr/bin/env python3
"""A soft time limit in 60 lines. Linux only (reads /proc).

Past --limit the command keeps running while it is ACTIVE: its process tree
used CPU, or the --watch file grew, within the last --idle seconds. It is
killed only when idle that long, or at --hard-mult x limit.

    wait_active.py --limit 900 [--idle 300] [--hard-mult 4] [--watch build.log] -- make test

This is the reference version, short enough to read in one sitting. The CLI
(`npx holy-time-is-money wait-active`) does the same with more care:
SIGTERM before SIGKILL, signal forwarding, macOS support.
"""
import argparse, os, signal, subprocess, sys, time

TICKS = os.sysconf("SC_CLK_TCK")


def tree_cpu(root):
    """CPU seconds of root and all its descendants, including children already reaped."""
    kids, cpu = {}, {}
    for d in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{d}/stat") as fh:
                f = fh.read()
        except OSError:
            continue  # ended while we were looking
        f = f[f.rindex(")") + 2:].split()  # the name may contain spaces
        kids.setdefault(int(f[1]), []).append(int(d))  # f[1] = parent pid
        cpu[int(d)] = sum(int(x) for x in f[11:15])  # utime stime cutime cstime
    total, todo = 0, [root]
    while todo:
        p = todo.pop()
        total += cpu.get(p, 0)
        todo += kids.get(p, [])
    return total / TICKS


def size(path):
    try:
        return os.stat(path).st_size
    except (OSError, TypeError):
        return 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--limit", type=float, required=True)
    ap.add_argument("--idle", type=float, default=300)
    ap.add_argument("--hard-mult", type=float, default=4)
    ap.add_argument("--watch")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    idle = min(a.idle, a.limit)
    p = subprocess.Popen(cmd, start_new_session=True)  # own process group: the whole tree is killable
    poll = min(15, max(0.2, idle / 4))
    t0 = last_active = time.monotonic()
    cpu, sz, said = tree_cpu(p.pid), size(a.watch), False
    while True:
        try:
            return p.wait(timeout=poll)
        except subprocess.TimeoutExpired:
            pass
        now = time.monotonic()
        cpu2, sz2 = tree_cpu(p.pid), size(a.watch)
        if cpu2 - cpu >= 0.03 * poll or sz2 != sz:  # 3% of one core, or new output
            last_active = now
        cpu, sz = cpu2, sz2
        el = now - t0
        if el < a.limit:
            continue
        if el >= a.limit * a.hard_mult or now - last_active >= idle:
            why = "hard cap" if el >= a.limit * a.hard_mult else f"idle {now - last_active:.0f}s"
            print(f"wait_active: killed at {el:.0f}s ({why}, limit {a.limit:.0f}s)", file=sys.stderr)
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            p.wait()
            return 124
        if not said:
            said = True
            print(f"wait_active: limit {a.limit:.0f}s passed, still active; extending", file=sys.stderr)


sys.exit(main())
