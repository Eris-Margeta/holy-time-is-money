---
name: holy-time-is-money
description: Cut wall time in day-to-day agent and CI work. Use when a test suite, build, CI run or watch loop is slow, when a step was killed by a timeout while it was still working, when a cache does not seem to help, when you are about to rerun a long suite, wait on a long job, or poll a log, or when the user asks to speed up tests, builds, CI or agent operation. Teaches measure first, redo less, wait less, kill less, watch cheaper.
---

# Holy Time Is Money

The expensive thing in agent operation is rarely CPU. It is an agent or a
person **waiting**, and work being **redone** although nothing that could
change its result has changed. Every practice here does one of four things:
wait less, redo less, kill less, watch cheaper.

Results depend on the project. Measure before and after; do not report a
saving you did not measure.

## When this is not a good fit

Say so and stop if:

- the slow thing runs once a week and nobody waits for it;
- the whole loop (edit, build, test) already takes under a minute;
- there is no way to measure it and the user does not want one added.

Speed work on something nobody waits for is its own kind of waste.

## The order of work

1. **Measure.** Find where wall time goes before changing anything.
2. **Pick the largest measured item.** Not the most interesting one.
3. **Apply one fix.** Smallest change that removes the waste.
4. **Prove it.** Same measurement, before and after, from real runs.
5. **Guard it.** Add the check that fails if the saving silently disappears.

### 1. Measure

```sh
npx holy-time-is-money audit                 # configs, scripts, ledger
npx holy-time-is-money audit --logs ci-logs/ # plus cache stats and kills in logs
npx holy-time-is-money time --label unit-tests -- npm test   # record a run
```

`time` appends one line per run (time, label, input key, seconds, exit code)
to `.htim/ledger.tsv`. After a few days `audit` can rank real costs: repeats
on identical input, time inside red runs, kills by a time limit, labels that
pass and fail on the same input.

Without the CLI: wrap slow commands so each run appends
`date, label, git tree id, seconds, exit code` to a file, then sort and sum.

### 2. The patterns, by what they cost

| You see | It means | Do |
|---|---|---|
| `rc=124`, "timed out", a step killed near the end | a fixed timeout killed work that was still working | `wait-active --limit <same> -- <cmd>`: extends while the process tree uses CPU or its log grows; stops when idle or at the hard cap |
| cache stats with `hits=0` every run, or `stored=0` | a cache that does nothing | `cache-doctor <logs>`; fix the write path or key; add a run-twice test |
| the same suite running again on the same commit | repeat on identical input | reuse the pass, keyed on a content hash of inputs + tool versions |
| every job runs for a docs-only change | no changed-path selection | map jobs to the paths they read; skip what the change cannot affect |
| a suite rerun to check a one-line fix | rerun waste | run the one failing test until green, then the full suite once |
| red run takes as long as a green one | no fail-fast | stop siblings at the first gating failure; cheap checks first |
| a full rebuild after each edit | wrong loop | hot reload / incremental for iterating, full build only for proof |
| `sleep 60` in a loop | blind waiting | `wait-file <state file> --timeout 60` or a short poll with the old sleep as the cap |
| agents queueing for one machine | scarce machine | measure queue wait and idle-held time before adding capacity |

### 3. Rules for your own behaviour as an agent

These cost nothing to adopt and apply in every repository.

- **Before rerunning anything long, state what changed since the last result.**
  If nothing changed, do not run it; reuse the result.
- **One failing test first.** Reproduce with the single-test filter. Run the
  full suite once, at the end.
- **Fast loop for iterating, real build for evidence.** Never present output
  of a hot-reload or debug path as proof. Proof comes from a full, clean run.
- **Never read a whole log into context.** Send output to a file; read the
  exit code, the last lines, and grep for what you need.
  `time --quiet --label x -- <cmd>` prints one line: `OK x rc=0 wall=41s log=…`.
- **Do not poll by sleeping.** Wait on the state file or the process, with a
  timeout. A silent log is not a hang; check CPU before declaring one.
- **Long work runs detached** from your own turn, with its log in a file and
  one result line at the end. Then a session limit cannot kill it.
- **A job that is "still running" is not a failure.** Keep waiting while it is
  active. Report its real result.
- **Do not start a second agent for work another is already doing.** One
  reads, writes a short facts file, the rest read the facts file.
- **Use the smallest model that can do the step.** Searching and summarising
  logs rarely needs the largest one.
- **A script's exit code is its last command.** End run scripts with an
  explicit verdict computed from the results; make cleanup `|| true`. A
  cleanup failure that turns a green run red buys a full rerun.

### Enforced, not only advised

In a repository set up with `npx holy-time-is-money init` (or `hooks
install`), hooks enforce the rules above:

- a slow step in the foreground (builds, test suites, clones, `git worktree
  add`, deploys, or anything measured slow in `.htim/steps.tsv`) is
  **blocked**; the message gives the rerun: `run_in_background: true`, or
  `npx holy-time-is-money wait-active --limit <dur> --summary -- <cmd>`.
  Use one of them; do not try to get around the hook.
- every tool call's wall time is recorded; a step far slower than its median
  gets feedback: find what changed before running it again.
- every session start (and resume, and compaction) shows the top measured
  wastes and the open speedups: start with those.
- **handover**: a prompt for a successor session (`claude -p`, `codex exec`,
  `gemini -p`) must contain the block from `npx holy-time-is-money handover`;
  launches without it are blocked. Check a prompt file with
  `npx holy-time-is-money verify-handover <file>`.
- record a slow loop you found: `npx holy-time-is-money speedup add "<where>
  <cost now> -> <fix>"`; close it with the measured after-number:
  `speedup done <id> --note "<before> -> <after>, n runs"`.
- `npx holy-time-is-money doctor` exits 1 when enforcement is off. If it
  fails, say so and fix it (`hooks install`) before other work.

### 4. Prove it

Report every fix as:

```
SPEEDUP: <where>  <cost before> -> <cost after>  (how measured, n runs)
```

If the after number is not measured yet, write `after: not measured`. Do not
estimate it.

### 5. Guard it

- A cache gets a test: run twice, assert the second run has hits and stores
  nothing (`cache-doctor --twice -- <cmd>` exits 1 otherwise).
- A cache prints `hits= misses= stored=` on every run.
- Pass reuse and caches are bypassed for release and evidence runs.
- Red results are never cached.
- Every soft limit keeps a hard cap.

## What must never be traded for speed

- **Correctness of the verdict.** A stale cache hit is worse than no cache.
  Keys cover every input that can change the result, including tool versions.
- **Evidence.** What you show a person, and what gates a release, comes from
  a real full run.
- **Other people's processes.** Kill only process groups you started.

## Reference

- Chapters: https://github.com/Eris-Margeta/holy-time-is-money/tree/main/docs
- CLI: `npx holy-time-is-money --help`
