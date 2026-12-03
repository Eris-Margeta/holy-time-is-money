# Watching long runs

Something long is running: a build, a suite, a deploy. Someone has to decide
when it has taken too long, notice when it finishes, and do both without
spending more than the run itself. Three mistakes are common. Killing work
that is still working. Sleeping through the moment it finished. Reading the
whole log to learn one bit of information.

- [Activity-based timeouts](#activity-based-timeouts)
- [Hang and stall detection](#hang-and-stall-detection)
- [Event waits instead of sleeps](#event-waits-instead-of-sleeps)
- [Token-cheap watching](#token-cheap-watching)

## Activity-based timeouts

**Problem.** `timeout 1500 ./deep-check` is a guess. Somebody measured the
step once, at 900 seconds, and added a margin. Then the suite grew, or the
machine was busy, and the step needed 1,520 seconds. The timeout killed a
healthy process at 99%. The rerun repeated all of it, after waiting in the
queue again.

A fixed timeout answers "has this been running a long time?". The question
that matters is "is this still doing something?".

**Measure it.** Count exit code 124 (the code `timeout` uses), and for each
one ask whether the process was still using CPU or still writing output when
it died.

```sh
npx holy-time-is-money audit --logs ci-logs/     # counts kills in logs and ledger, finds `timeout N cmd` in scripts
```

On our fleet: a deep regression suite killed at exactly 1,500 seconds while
still working; seven kills with `rc=124` on the build machine in two days;
three whole agent tasks lost, 10 to 30 minutes each, to a check timeout.

**Fix.** Make the limit soft.

```
0 ─────────── limit ─────────────────────────────── hard cap
  runs freely   │ still active?  yes → keep going     │ stop, whatever
                │                no, for --idle → stop │ it is doing
```

- Up to the **limit**, nothing happens.
- Past the limit, the run continues **while it is active**: its process
  tree used CPU, or its output grew, within the last *idle* window (default
  5 minutes).
- It is stopped when it has been idle that long, or at the **hard cap**
  (default 4 × limit), whichever comes first.

```sh
npx holy-time-is-money wait-active --limit 25m -- ./deep-check
npx holy-time-is-money wait-active --limit 25m --watch build.log -- ./build.sh > build.log 2>&1
```

What "active" has to mean to work in practice:

- **The whole tree, not the root.** The root is usually a shell or a runner
  that sleeps while its children work. Walk children by parent pid; keep
  processes in the same session too, because browsers and build daemons
  double-fork and get re-parented.
- **CPU time, from the kernel.** On Linux, `utime + stime` (and the reaped
  children's `cutime + cstime`) from `/proc/<pid>/stat`. A threshold of a
  few percent of one core separates work from an idle event loop.
- **Or output growth**, for steps that wait on something remote and print
  progress while they do.
- **One line when extending, one when stopping.** So the log says what
  happened and why.

Exit codes stay compatible with `timeout`: the command's own code when it
finishes, 124 when it was stopped.

**The caveat that makes the hard cap mandatory.** A process spinning at 100%
CPU in an infinite loop is "active". Activity is evidence of work, not of
progress. The hard cap bounds that case. Never remove it.

**Minimal example.** [`examples/01-wait-active/wait_active.py`](../examples/01-wait-active/wait_active.py)
is the mechanism in 60 lines of Python. Its check runs three cases:

```
PASS idle command killed at the limit      (rc=124, 2.4s)
PASS working command ran past the limit     (rc=7, its own exit code, 4.1s)
PASS spinning command stopped at hard cap   (rc=124, 4.5s)
```

Our result: applied at nine call sites, with unit tests for the helper. The
kill rate after the change is **not measured** yet; the baseline above is
what it will be compared with. The `/proc` path is what we run; the CLI's
macOS path (via `ps`) is implemented and its parser is unit-tested, but we
have not measured it in production use.

## Hang and stall detection

**Problem.** The opposite failure: a run that will never finish, and nobody
notices for hours. And its false alarm: a run declared hung because its log
went quiet while it was compiling one large file.

**Measure it.** Two different conditions, with different signals:

| Condition | Signal | Not a signal |
|---|---|---|
| **Hang**: the process is alive and doing nothing | no CPU, no I/O, no output, for N minutes | a silent log alone |
| **Stall**: activity without progress | the same step failing repeatedly; no new verified result for N minutes; output that repeats | high CPU alone |

**Fix.**

- **Hang: require two flat signals.** Flag a hang only when the log is
  silent *and* the process tree's CPU and I/O counters are flat. On a
  systemd machine the unit's cgroup has both counters; elsewhere, the
  process tree walk from the previous section. We warn at 10 minutes flat
  and stop at 20. `wait-active` does this for the common case: past its
  limit, an idle tree is stopped.
- **Stall: count outcomes, not minutes.** Stop a worker whose same step has
  failed K times, or that has produced no verified progress for N minutes.
  "Verified" is whatever your process treats as real: a commit, a passing
  check, a new line in a results file.
- **Always a hard cap.** On hosted CI, set `timeout-minutes` on every job
  (the default on GitHub-hosted runners is 6 hours). `audit` flags workflows
  without one. The hard cap is for the case no detector anticipated.
- **Stop the tree.** A hang detector that kills the root and leaves a
  browser or a simulator running has made the machine worse.

**Minimal example.** A loop guard for anything that retries:

```sh
fails=0
until ./step.sh; do
  fails=$((fails + 1))
  [ "$fails" -ge 3 ] && { echo "NOT OK step: failed $fails times in a row, stopping"; exit 1; }
done
```

## Event waits instead of sleeps

**Problem.** A loop sleeps 120 seconds, then looks. The state it is waiting
for changed at second 3. With twenty such waits a day, most of an hour goes
to sleeping after the answer was available. And on the slow day, 120 was too
short and the next step ran against a system that was not ready.

**Measure it.** `audit` finds literal sleeps of 30 seconds or more, and marks
the ones inside loops. For each, the cost per pass is up to the full sleep.

**Fix.** Wait for the condition, with the old sleep as the upper bound.

| Waiting for | Wait on |
|---|---|
| a state or result file | the file's size, mtime, existence |
| a process to end | the process (`wait`, `tail --pid`) |
| a service to come up | its port or health endpoint, polled every second |
| a job in a remote system | its status call, polled at a rate that system is comfortable with |

```sh
# before
sleep 120; cat state.json

# after: returns when the file changes; 124 after 120 s without a change
npx holy-time-is-money wait-file state.json --timeout 120 && cat state.json
```

A `stat` every second costs nothing measurable. For local state, polling at
1 to 5 seconds is simpler and more portable than file-system notification
APIs, and close enough to instant.

Write state files so that waiting on them is safe: write to a temporary
name and rename, so a reader never sees half a file.

**Minimal example.** [`examples/06-event-wait/wait_for_change.sh`](../examples/06-event-wait/wait_for_change.sh),
20 lines of shell. Its check has a job that finishes after one second:

```
     blind sleep 5:          noticed after 5.0s
PASS event wait (max 5): noticed after 1.1s
```

Our result: three loop sleeps replaced this way, worst-case latency per
action from 120 seconds to 2 to 5. The end-to-end effect is **not
benchmarked**.

## Token-cheap watching

**Problem.** For an agent, looking is not free. Every `tail` of a log goes
into its context, is paid for, and pushes out something more useful. An
agent that checks a build log once a minute for twenty minutes has read
twenty screens of compiler output to learn one fact: it finished, green.

**Measure it.** Per tool call, bytes returned to the agent. Per watched
job, the sum. Compare it with the size of the answer (`OK`, or `NOT OK` and
the reason: under 200 bytes).

**Fix.** Four parts, usable separately.

**1. Detach long work from the watcher.** Start it under a supervisor (a
systemd unit, a job scheduler, at least its own session), with its output in
a file. Then the agent's turn ending, a session limit, or a dropped
connection cannot kill it.

**2. One line at the end.** The job appends exactly one line to an inbox
file when it finishes:

```
14:02:11 build DID rc=0 wall=412s build finished: 5000 units
14:03:40 e2e DIDNT rc=1 wall=501s assertion failed: cart total
```

Verdict, exit code, wall time, last line of output. Everything else stays in
the log file.

**3. A bell, not a poll.** The watcher blocks on the inbox and wakes only
when there is a new line. Output is capped (a few lines, a few hundred
bytes, then "+K more"). While nothing happens, nothing is read.

**4. Quiet by default for everything else.** Any command of unknown output
size goes through a wrapper that writes the log to a file and prints one
line:

```sh
npx holy-time-is-money time --quiet --label unit-tests -- npm test
```

```
OK unit-tests rc=0 wall=41s log=.htim/logs/unit-tests-2026-12-04T10-02-11-000Z.log
```

On failure the last lines of the log follow, and no more. The agent greps
the file for what it needs instead of reading it.

A budget makes the rule stick. We reject any tool result over 4 kB in our own
agents, which forces output through the quiet wrapper. Each rejection is a
signal that someone was about to read a log instead of asking it a question.
The budget fired several times while we were writing this repository. That
is the failure it exists to catch.

**Minimal example.** [`examples/07-one-line-watch`](../examples/07-one-line-watch):
two detached jobs write 5,000 log lines each; the watcher learns both results
by reading two lines.

```
PASS watched two jobs by reading 120 bytes; their logs hold 162842 bytes
```

This is attention and token saving. We have not put a time number on it.
