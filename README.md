<p align="center">
  <img src="assets/hero.svg" alt="Holy Time Is Money: wall-time saving for everyday AI-agent operation. Wait less, redo less, kill less, watch cheaper." width="100%">
</p>

<p align="center">
  <a href="https://github.com/Eris-Margeta/holy-time-is-money/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Eris-Margeta/holy-time-is-money?style=social"></a>
  <a href="https://www.npmjs.com/package/holy-time-is-money"><img alt="npm version" src="https://img.shields.io/npm/v/holy-time-is-money"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/github/license/Eris-Margeta/holy-time-is-money"></a>
  <a href="https://github.com/Eris-Margeta/holy-time-is-money/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Eris-Margeta/holy-time-is-money/actions/workflows/ci.yml/badge.svg"></a>
</p>

# Holy Time Is Money

**The expensive part of running AI agents is not the compute. It is the waiting, and the work done twice.**

An agent edits one line and rebuilds the whole app. A suite runs again on a
commit it already passed. A timeout kills a build at 99% and the rerun
starts from zero, after queueing again. A cache prints `hits=0 stored=0` on
every run and nobody reads it. A watcher sleeps two minutes for something
that finished in three seconds.

None of these fail. They only cost time, so they stay.

Holy Time Is Money is a working method for finding and removing that waste
in everyday agent and CI operation: tests, builds, runners and queues,
watching long runs, and the agent's own habits. This repository is three
things:

- a **knowledge base**: six chapters, each practice with its problem, how to
  measure it, the fix, and a minimal example;
- **nine runnable examples**, each with a check that proves what it claims;
- a small **CLI and an AI-agent skill** that measure the waste, fix the two
  most common causes, and teach the method to your agent.

```sh
npx holy-time-is-money audit
```

We make no promises about what you will save. Results depend on where your
time goes and on how the practices are applied. Numbers appear here only
where we measured them, and each one says how.

## Contents

- [Four ways to waste less](#four-ways-to-waste-less)
- [Install: npm or bun](#install-npm-or-bun)
- [Quick start](#quick-start)
- [The CLI](#the-cli)
- [Idle resources are waste](#idle-resources-are-waste)
- [Bundled CI](#bundled-ci)
- [The chapters](#the-chapters)
- [Examples](#examples)
- [For AI agents](#for-ai-agents)
- [What we measured](#what-we-measured)
- [What is never traded for speed](#what-is-never-traded-for-speed)
- [When this is not a good fit](#when-this-is-not-a-good-fit)
- [Contributing](#contributing)

## Four ways to waste less

Every practice in this repository does one of four things.

| | The waste | The practice |
|---|---|---|
| **Wait less** | agents queue for one machine; loops sleep past the event; an edit costs a full build | measure the queue before adding capacity; wait on state, not on the clock; hot reload for iterating |
| **Redo less** | suites rerun on identical input; every item is re-tested because one changed; a full suite checks a one-line fix | pass reuse keyed on content; content-hash caches; one failing test first, one full run after |
| **Kill less** | a fixed timeout kills a step that was still working; four shards keep running after the run is already red | activity-based limits with a hard cap; fail-fast across shards |
| **Watch cheaper** | an agent tails a log every minute; 4,000 lines enter its context to say "passed" | logs to files; one `OK` / `NOT OK` line; a bell instead of polling |

And one rule above the four: **measure first.** A fix applied where no time
is spent saves nothing.

## Install: npm or bun

The same package runs on Node 18+ and on Bun 1.1+; pick the tool you already use.

| | npm (Node 18+) | bun (1.1+) |
|---|---|---|
| run once | `npx holy-time-is-money audit` | `bunx holy-time-is-money audit` |
| run on the Bun runtime | | `bunx --bun holy-time-is-money audit` |
| add to a project | `npm install -D holy-time-is-money` | `bun add -d holy-time-is-money` |
| install globally | `npm install -g holy-time-is-money` | `bun add -g holy-time-is-money` |

Plain `bunx` honours the package's `#!/usr/bin/env node` line (Node when it is
installed); `bunx --bun` runs it on Bun itself. Both are tested in CI, as is the
packed tarball under `npx` and `bunx`.

## Quick start

Find out where the time goes. This reads CI configuration and scripts, and
changes nothing:

```sh
npx holy-time-is-money audit
```

Start recording wall time for the commands people and agents wait for:

```sh
npx holy-time-is-money time --label unit-tests -- npm test
```

After a few days the audit ranks real costs from that ledger: repeats on
identical input, time inside red runs, kills by a time limit. Add your CI
logs to find dead caches:

```sh
npx holy-time-is-money audit --logs ci-logs/
```

Replace the fixed timeout around your longest step:

```sh
# before:  timeout 1500 ./deep-check
npx holy-time-is-money wait-active --limit 25m -- ./deep-check
```

Teach your coding agent the method, **and enforce it**:

```sh
npx holy-time-is-money init      # skill + AGENTS.md section + hooks
npx holy-time-is-money doctor    # exit 1 when enforcement is off
git add .claude AGENTS.md .gitignore && git commit -m "Enforce wall-time rules"
```

`init` installs hooks into `.claude/settings.json` (your existing hooks are
kept). From then on, in every session and every clone: a slow build, test
suite, clone or deploy run in the foreground is blocked with the exact
command to rerun it in the background or under `wait-active`; every tool
call's wall time lands in `.htim/steps.tsv`; every new session, resume and
compaction starts with the rules and the top 3 measured wastes; and an agent
launch (`claude -p`, `codex exec`, `gemini -p`) without the handover block
is blocked. → [docs/enforcement.md](docs/enforcement.md)

Node 18 or newer. No dependencies. Linux and macOS.

## The CLI

| Command | What it does |
|---|---|
| `audit [path]` | Scans CI configs, scripts, logs and the ledger for waste. Ranked report: measured costs first, unmeasured patterns after, labelled as such. |
| `wait-active --limit D -- <cmd>` | A time limit that extends while the command's process tree is working, and stops it when idle or at a hard cap. Drop-in for `timeout`. |
| `cache-doctor <logs>` | Finds caches with 0 hits or 0 stores. `--twice -- <cmd>` runs a command twice and fails unless the second run hits. |
| `time --label L -- <cmd>` | Records wall time, input key and exit code in a ledger. `--quiet` sends output to a file and prints one line. |
| `wait-file <path>...` | Returns when a state file changes, instead of sleeping. |
| `init` | Installs the agent skill, a short `AGENTS.md` section and the enforcement hooks. |
| `hooks install` | Merges the enforcement hooks into `.claude/settings.json` (or `--agent gemini`, `--local`, `--user`), keeping existing hooks. |
| `doctor` | Exits 1 when enforcement is off: hooks missing or disabled, hook script not blocking, no recent step recorded. For CI and session self-checks. |
| `handover` / `verify-handover <file>` | Prints the block every handover prompt must carry / exits 1 when a prompt lacks it. |
| `speedup add\|done\|list\|close\|reopen` | Open speedups, carried into every session start and handover: manual entries first, then the top auto entries by cost (10). `close --auto` / `reopen --auto` flip the status of auto entries in bulk. |
| `guard -- <cmd>` | The hook policy as a wrapper, for agents without hooks. |
| `idle check\|reason\|reasons\|report` | Probes the declared resources; an idle one needs a reason. `check --strict` exits 1 for unexplained idle past its grace. |
| `bundle add\|status\|run\|bisect` | Bundled CI: a ledger of landed changes, one full run per tree (a green tree is never run twice), bisect over first-parent merges when a full run is red. |

### `wait-active`: a limit that does not kill working processes

```
$ npx holy-time-is-money wait-active --limit 25m -- ./deep-check
wait-active: limit 25m 00s passed, not idle (CPU 14.2s in the last 15s); extending, hard cap 1.7 h
```

Up to the limit, nothing happens. Past it, the command keeps running while
its process tree uses CPU or a watched log grows. It is stopped after five
idle minutes, or at four times the limit. Exit codes match `timeout`: the
command's own, or 124. A process that spins forever is "active", which is
why the hard cap is not optional. → [docs/watching.md](docs/watching.md#activity-based-timeouts)

### `cache-doctor`: the cache that never stores

```
$ npx holy-time-is-money cache-doctor ci-logs/
NEVER STORES  squeeze cache  hits=0 misses=4900 stored=0
              4900 misses, 0 hits and 0 entries stored over 2 run(s): the write path is not working
OK            routes cache  hits=185 misses=185 stored=185
              hit rate 50% over 2 run(s)
```

A cache that does nothing never fails; it is only slow. `cache-doctor` reads
the counters from your logs (generic `hits= misses= stored=` lines, GitHub
Actions cache, Turborepo, Nx, Gradle, Bazel, ccache, sccache).
`cache-doctor --twice -- <cmd>` is the test every cache should have: run
twice on unchanged input, the second run must hit. → [docs/tests.md](docs/tests.md#the-cache-that-never-stores)

### `audit`: ranked, and honest about what it knows

```
MEASURED: from your ledger and logs, ranked by wall time
 1. work repeated on identical input after it had passed  (repeat-on-identical-input)
    cost: 2.2 h  (~5.1 h per week at this rate)
    ...
NOT MEASURED: patterns in configuration; where to look, not what you will save
 4. fixed timeout around a command  (fixed-timeout)
    cost: [high] 3 places
    - scripts/gate.sh:14  timeout 1500 ./deep-check
```

A `sleep 120` in a monthly script costs nothing. The same line in a loop
that runs all day is your largest item. Configuration cannot tell the two
apart; the ledger can. The audit keeps the two kinds of finding separate
and does not put a number on what it did not measure. (The report above
shows the format; the figures are illustrative.) → [docs/measure-first.md](docs/measure-first.md)

Full reference: [packages/cli/README.md](packages/cli/README.md).

## Idle resources are waste

A build host, a CI runner or a worker pool that sits idle costs the same as one
that works. The rule: **every resource is used unless it is not needed, and
"not needed" requires a reason.** Nothing else flags idle capacity: a slow step
shows up in the step log, an idle machine shows up nowhere. So declare the
resources and probe them.

`.htim/resources.tsv` (created with a documented header on the first
`htim idle check`), one resource per line, tab-separated:

| Column | |
|---|---|
| `name` | letters, digits, `.` `_` `-` |
| `kind` | free text: `runner`, `build-host`, `worker-pool`, ... |
| `probe` | shell command (`sh -c`, in the project dir, `HTIM_RESOURCE=<name>`). Exits 0 and prints `busy`, `idle` or `asleep`, optionally followed by a detail. `asleep` means no work is expected on this resource: it is explained (the report shows it as `asleep`), never alarms and never fails `--strict`. Anything else (another exit code, other output, timeout) is `unknown`: counted and shown, never taken as busy. |
| `cost_per_hour` | optional; the report prices unexplained idle with it |
| `grace_min` | optional minutes idle before `check --strict` fails (default `--grace`, else 15) |

Example probes (tabs between the columns):

```
# a self-hosted GitHub Actions runner: busy while it runs a job
ci-runner-1  runner       gh api repos/OWNER/REPO/actions/runners --jq '.runners[]|select(.name=="ci-runner-1")|if .busy then "busy" else "idle" end'  0.80  15
# a build Mac: busy while xcodebuild or a queued job runs
build-mac    build-host   ssh build-mac 'pgrep -q xcodebuild && echo busy xcodebuild || echo idle'  2.50  20
# a worker pool: busy while any worker has a job
workers      worker-pool  n=$(redis-cli llen jobs:active) || exit 1; [ "$n" -gt 0 ] && echo "busy $n jobs" || echo idle
```

A probe that reports `busy` must mean real work: a job that fails every run
"keeps the machine busy" and is still waste; probe for jobs that make progress.

```
htim idle check [--strict] [--grace <min>] [--timeout <dur>]   # probe all (parallel, 20s cap each), append .htim/idle.tsv
htim idle reason <resource> "<why not needed>" [--until <dur>] # explain it (>= 10 chars; default 2h, max 7d)
htim idle reasons                                              # list, expired ones marked
htim idle report [--since <dur>]                               # busy %, idle h explained/unexplained, cost
```

```
$ htim idle check --strict
busy    ci-runner-1  1 job
idle    build-mac    idle 2.3 h, no reason (grace 20m 00s)
IDLE-NO-REASON build-mac 138m -> use it or: htim idle reason build-mac "<why not needed>" --until <dur>
idle check: 1 busy, 1 idle (1 without reason past grace), 0 unknown
$ echo $?
1
```

An idle resource counts as idle from the first idle sample after its last busy
or asleep one (a resource that wakes from `asleep` alarms only after the grace of real idle); an expired reason stops counting, so the same idle machine fails again.
Run `htim idle check --strict` on a schedule (cron, a systemd timer, CI) so
idle capacity fails loudly. `htim handover` carries an "Idle resources"
section (unexplained idle per resource since the last handover), and the
session-start rules carry the rule line. The files sit next to
`.htim/steps.tsv` (`HTIM_STEPS` moves all of them).

## Bundled CI

A full CI run per landed change pays the full suite N times for N changes,
and most of those runs test a tree that the next change replaces minutes
later. Bundle instead: each change gets a smoke run of the areas it touched,
and the full suite runs **once per bundle** of changes: when you ship, once a
day, or when the runner is idle and the bundle is large. A tree that already
passed the full suite is never run again, and a red full run is bisected over
the merges of the bundle, so finding the culprit costs log2(N) runs, not N.

```
htim bundle add    --ledger F --card ID --sha S [--tree T] --smoke green|red|skip
htim bundle status --ledger F [--repo DIR]
htim bundle run    --ledger F --repo DIR [--rev REF] -- <full CI command>
htim bundle bisect --ledger F --repo DIR --good SHA [--bad REF] -- <command>
```

- `add` records one landed change (the tree defaults to the tree of `--sha`).
- `status` prints one line each: `green <sha> <tree>|none`, `cards <n> <ids>`
  (landed since the green full run; with `--repo`, by ancestry), `red <sha>
  <tree> [<jobs>]|none`, `avoided <n>`.
- `run` resolves the tree of `REF` (default `HEAD`). When it is the green tree
  it prints `BUNDLE-SKIP same tree`, appends an avoided row and exits 0.
  Otherwise it runs the command once in the foreground in `DIR` (a `REF` other
  than the checked-out commit runs in a temporary worktree): exit 0 writes
  the `.green` marker and removes `.red`, any other exit writes `.red`. It exits
  with the command's code. A red marker is the signal to hold shipping until a
  green full run; landing can go on.
- `bisect` takes the first-parent merge commits in `good..bad`, confirms that
  `bad` is red, then binary-searches them, each run in a temporary git worktree
  that is removed afterwards (the command's output goes to stderr). It prints
  `BUNDLE-CULPRIT <merge sha> <card or ->` (exit 0), or `BUNDLE-NOCULPRIT`
  (exit 3) when `bad` is green. Pass only the red jobs to the command.

The ledger is a TSV file, one row per landed change on the integration branch:

```
# card<TAB>merge_sha<TAB>tree<TAB>smoke<TAB>time
fix-login	3f2a...	9c41...	green	2026-12-18T19:14:05+01:00
-	3f2a...	9c41...	avoided	2026-12-18T23:00:01+01:00
```

`smoke` is `green`, `red` or `skip`; `avoided` (card `-`) marks a full run
that `bundle run` skipped because the tree was already green, so `status`
counts the runs you did not pay for. `time` is ISO-8601 with an offset. The
markers sit next to the ledger (`F` minus `.tsv`, plus `.green` / `.red`), one
line: `<sha> <tree> [<jobs,comma-separated>]`.

## The chapters

Each practice is written the same way: **the problem, how to measure it, the
fix, a minimal example.**

| Chapter | Covers |
|---|---|
| [Measure first](docs/measure-first.md) | the wall-time ledger; the waste audit; ranking per week; before/after proof; guarding a saving |
| [Tests](docs/tests.md) | content-hash caches whose keys cannot go stale; the cache that never stores; pass reuse; changed-path selection; the single-test loop; fail-fast across shards; flaky-test quarantine with evidence |
| [Builds](docs/builds.md) | incremental and hot reload for the edit loop; full builds only for proof; shared build caches; no-op detection; build-lock waits |
| [Tools, runners and queues](docs/runners-and-queues.md) | not creating the queue; slots sized by measured headroom; releasing idle-held slots; CI caches on your own runners; warm vs ephemeral machines |
| [Watching long runs](docs/watching.md) | activity-based timeouts; hang and stall detection; event waits instead of sleeps; token-cheap watching |
| [Enforcement](docs/enforcement.md) | hooks that block slow foreground steps, record every step, inject measured wastes into every session and successor; the handover gate; `doctor` |
| [Agent operation](docs/agent-operation.md) | no duplicate parallel agents; the lowest model that can do the job; read budgets for big logs; rerun minimisation; not giving up early |

Also: [the rules on one page](docs/rules.md), [field notes](docs/field-notes.md)
(what we measured and what we did not), and a [glossary](docs/glossary.md).

## Examples

Nine small, dependency-free examples in shell, Python and Node. Each has a
`check.sh` that runs it and asserts the behaviour it claims.

```
$ examples/run-all.sh
OK     01-wait-active checks=3 wall=11s
OK     02-content-hash-cache checks=7 wall=4s
OK     03-pass-reuse checks=9 wall=0s
OK     04-fail-fast checks=3 wall=8s
OK     05-single-test-first checks=2 wall=7s
OK     06-event-wait checks=2 wall=8s
OK     07-one-line-watch checks=3 wall=3s
OK     08-wall-ledger checks=4 wall=5s
OK     09-flaky-evidence checks=4 wall=0s
9/9 examples OK in 46s
```

| Example | Shows |
|---|---|
| [01-wait-active](examples/01-wait-active) | the soft limit in 60 lines of Python: idle killed at the limit, working process allowed past it, spinner stopped at the hard cap |
| [02-content-hash-cache](examples/02-content-hash-cache) | a per-item cache keyed by content, and the broken-write bug that only a run-twice test catches |
| [03-pass-reuse](examples/03-pass-reuse) | skip a job that passed on identical inputs; doubles as changed-path selection |
| [04-fail-fast](examples/04-fail-fast) | stop sibling shards at the first red: verdict after 1 s instead of 6 |
| [05-single-test-first](examples/05-single-test-first) | one failing test until green, then the suite once |
| [06-event-wait](examples/06-event-wait) | wait on a state file instead of `sleep` |
| [07-one-line-watch](examples/07-one-line-watch) | detached jobs, a one-line inbox, a watcher that reads 120 bytes instead of 160 kB of logs |
| [08-wall-ledger](examples/08-wall-ledger) | the ledger and a waste ranking in plain shell and awk |
| [09-flaky-evidence](examples/09-flaky-evidence) | "flaky" as a measurement: pass and fail counts on identical input |

## For AI agents

Agents waste time in ways people do not: they rerun whole suites by reflex,
read entire logs into context, poll by sleeping, and give up on work that is
merely still running. The skill puts the method where the agent reads it.

```sh
npx holy-time-is-money init                  # SKILL.md + AGENTS.md section + hooks + .gitignore entry
npx holy-time-is-money init --print-prompt   # a prompt for any other agent
```

Rules an agent only reads fade by the first handover. So `init` also
installs **hooks** that enforce them in every session and every successor
session: slow foreground steps are blocked, every step is timed, every
session start carries the measured top wastes, and agent launches without
the handover block are refused. `doctor` fails when any of that is off.
→ [docs/enforcement.md](docs/enforcement.md)

The rules it installs, in short:

- before rerunning anything long, say what changed since its last result;
- one failing test first, the full suite once;
- fast loop for iterating, real build for evidence;
- logs go to files; results come back as one line;
- no fixed timeouts around long steps, no blind sleeps;
- "still running" is not a failure;
- report slow loops as `SPEEDUP: <where> <cost now> -> <fix>`, with
  before/after wall time once fixed.

It also tells the agent when the method is **not a good fit**, so it stops
instead of optimising something nobody waits for. → [skill/](skill)

## What we measured

One small fleet (a Linux orchestrator, two CI runners, one Mac, many
parallel agents), a sweep of three days of raw logs. Baselines:

| Waste | Measured |
|---|---|
| agents queued for the one Mac | 544 waits, 92 hours; median 290 s; one two-minute probe waited 80 minutes |
| red CI runs that ran every job to the end | 55 of 132 runs, 16.6 h; the failed jobs themselves took 1.8 h |
| CI repeated on an identical commit | 13 commits, 7.9 h |
| a fixed limit killing a build step | 7 kills in 2 days |
| a page-test cache that stored nothing | about 10 of 13+ minutes per run re-testing unchanged pages |

One fix has a measured after-number: hot reload took an iOS edit loop from
about 128 seconds to about 4.5 seconds per change. For most of the others
the fix is deployed and the after-number is **not measured yet**; the
chapters say so at each one. The full table, with estimates kept separate
from measurements, is in [docs/field-notes.md](docs/field-notes.md).

This is one fleet and one week. It tells you what to look for, not what you
will find.

## What is never traded for speed

- **A correct verdict.** A stale cache hit is worse than no cache. Keys
  cover every input that can change the result, including tool versions.
- **Evidence.** What a person signs off, and what ships, comes from a real
  full run. The fast path never produces proof.
- **A failure.** Red is never cached.
- **The hard cap.** Activity is not progress.
- **A number.** "Not measured" is a valid result. An estimate presented as
  a measurement is not.

## When this is not a good fit

- Nobody waits for the slow thing.
- Your whole loop, edit to verdict, is already under a minute.
- You are not willing to measure. Without a baseline these are opinions.

## Contributing

Corrections, counter-examples and field reports (with numbers, in either
direction) are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Security:
[SECURITY.md](SECURITY.md).

Part of the same family as
[holy-trinity-testing](https://github.com/Eris-Margeta/holy-trinity-testing).

## License

[MIT](LICENSE) © 2026 Eris Margeta Kurdali
