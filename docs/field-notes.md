# Field notes: what we measured

Every number in this repository comes from here. This page says where the
numbers come from, which are measurements and which are estimates, and what
we have not measured.

## The setting

One small fleet in December 2026: a Linux orchestrator, two Linux CI
runners, one Mac for Apple-platform builds, and many AI coding agents
working in parallel on several projects. The numbers are from a sweep of raw
logs over a 3-day window, unless a line says otherwise.

This is one fleet, one week, one way of working. Nothing here is a claim
about what you will find.

## Baseline (measured)

| Waste | Measured in the 3-day window |
|---|---|
| Agents queued for the one Mac (FIFO) | 544 waits, 92.0 h in total; median 290 s; maximum 4,838 s (a short probe waited 80 minutes) |
| Mac slot held while its CPU was below 25% | 1,095 of 4,851 sampled slot-minutes (22.6%, about 18 h) |
| Local CI runs that ended red, with every job run to the end | 55 of 132 runs; 16.6 h of 43.5 h. The failed jobs themselves: 1.8 h |
| CI run again on an identical commit | 13 commits; 7.9 h of repeats |
| Backend-language jobs in runs with no backend file changed | 30 jobs, 2.3 h |
| A fixed wall limit killed a step on the Mac | 7 kills (`rc=124`) in 2 days |
| One iOS task, run after run | 66 runs in 2 days: 34 green, 22 red, 3 killed |
| A page-test cache that never stored | `hits=0 stored=0` on 6 suites; about 10 of 13+ minutes per gate run re-testing unchanged pages |

"Hours" of queueing are agent-hours spent waiting, not machine-hours.

## Fixes with a measured result

| Fix | Before | After | How measured |
|---|---|---|---|
| Hot reload for the iOS edit loop | about 128 s per change | about 4.5 s per change | edit to screenshot, same project, same machine |
| Single failing test first | 40 minutes lost to three full-suite reruns on one task | one filtered run, then one full run | one task; the "after" is the procedure, not a timed comparison |

## Fixes without a measured result yet

These were deployed within hours of the sweep. We have baselines and no
after-numbers. They are in the chapters because we believe in the reasoning
and run them ourselves, not because we have proof.

| Fix | Status | After |
|---|---|---|
| Activity-based limit instead of fixed timeouts | applied at 9 call sites; helper unit-tested | kill rate: **not measured** |
| Page-test cache repaired (content key, greens only, counters, run-twice test) | in progress at the time of writing | **not measured** |
| Pass reuse on every rerun path | exists for one flow; being extended | **not measured** |
| Changed-path selection for backend jobs | existed for other jobs; being extended | **not measured** |
| Fail-fast across CI jobs | implemented | **not measured** |
| Headroom-based third slot on the Mac | deployed | queue time: **not measured** |
| Release of idle-held slots between phases | not done; measurement and idle notice only | n/a |
| State-file polling instead of 120 s sleeps | 3 loops changed; worst-case latency per action 120 s to 2-5 s | end to end: **not benchmarked** |

## Estimates (not results)

From the sweep, summing per-item estimates of avoidable time: about 108
hours per week across the fleet, or about 150 if idle-held slots are
counted separately. The items overlap (a killed run can also be a repeat),
so this is an upper bound on what was there to save. It is not what was
saved.

## Open leads (not findings)

- Whether Gradle's build cache and configuration cache were effective on our
  Android builds (4.3 h of Gradle in the window).
- CI infrastructure flakes, such as a database-start hook timing out and
  causing reruns (roughly an hour a week).

## Limits

- **Linux and one Mac.** The activity detection we run in production reads
  `/proc`. The CLI's macOS path uses `ps`; it is implemented and its parser
  is tested, and we have not measured it in production.
- **Self-hosted runners.** We have little data on hosted CI. The workflow
  rules in `audit` are based on documented behaviour of the platform, not
  on our own measurements there.
- **Small sample.** Three days. Enough to rank, not enough for confidence
  intervals.
- **Agents, heavily.** Our mix of many parallel agents makes queueing and
  rerun costs larger than in a team of people working serially.

## The tools and examples in this repository

The CLI's test suite and the examples are real and run in CI: the timings
they print (an idle process stopped at its limit, a fail-fast run reporting
after 1 s instead of 6) are properties of those small programs on the
machine that ran them. They show that the mechanisms work. They are not
measurements of your pipeline.

If you measure something with these practices, in either direction, we
would like to hear it: open a
[field report](https://github.com/Eris-Margeta/holy-time-is-money/issues/new?template=field_report.yml).

## A worktree add that takes 7 s one minute and 141 s the next (a large monorepo, 04.12)

`git worktree add` on a 2.7 GB repo (9.5k files, `* text=auto eol=lf`) spends all its time in the single-threaded checkout
(`check_updates`): 6 s on an idle disk, 141 s when the host is at load 60. The fetch and the lock were not the cause.
Fix the cause, not the timeout: `-c checkout.workers=0 -c checkout.thresholdForParallelism=100` halved it (5.2-6.4 s -> 3.2 s).
Time every step of the card loop (label, seconds) and alarm at more than 3x the rolling median, so the next 141 s is a line in the inbox, not a surprise.
