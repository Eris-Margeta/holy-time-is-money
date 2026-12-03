# Measure first

Read this chapter before the others. Every fix in this repository is easy to
apply in the wrong place. The cure for that is a number: where the wall time
actually goes, before and after.

The log sweep behind this repository was prompted by two incidents: a cache
that stored nothing and a timeout that killed a working step. Its largest
item turned out to be neither. It was agents queueing for one machine.

- [The wall-time ledger](#the-wall-time-ledger)
- [The waste audit](#the-waste-audit)
- [Ranking waste per week](#ranking-waste-per-week)
- [Before/after proof for every fix](#beforeafter-proof-for-every-fix)
- [Guard the saving](#guard-the-saving)

## The wall-time ledger

**Problem.** Nobody knows where the time goes. CI dashboards show job
durations, not what the job was given or whether it needed to run. Local
runs, agent runs and queue waits are recorded nowhere.

**Fix.** One line per run of anything slow, in a plain file:

```
<ISO time>  <label>  <input key>  <seconds>  <exit code>
```

```
2026-12-01T09:14:02.000Z	ci-full	tree:8c1f0a2be94d7713	1204.6	0
2026-12-01T09:41:55.000Z	ci-full	tree:8c1f0a2be94d7713	1198.2	0
2026-12-01T10:03:10.000Z	ios-build	tree:8c1f0a2be94d7713	1500.0	124
```

The **input key** is what makes the ledger more than a stopwatch. It
identifies what the run was given. Two lines with the same label and the
same key did the same work: the second and third lines above tell you,
without any further investigation, that 20 minutes were spent re-proving a
result, and that a build was killed at exactly 1,500 seconds.

```sh
npx holy-time-is-money time --label ci-full -- ./ci.sh
```

By default the key is git's tree id when the working tree is clean (so a
rebase or an amended commit message keeps the key) and `dirty` otherwise
(never counted as a repeat). Pass `--key` when the real input is something
else: a lockfile hash, a dataset version.

What to wrap: the commands people and agents wait for. The test command, the
build, the main check, and, separately, **the wait for a scarce machine**.
Queue time is invisible unless it gets its own label.

**Minimal example.** [`examples/08-wall-ledger/timed.sh`](../examples/08-wall-ledger/timed.sh)
writes the same format in 12 lines of shell, for places where Node is not
available.

## The waste audit

**Problem.** A ledger is data. Someone has to turn it into "do this first".

**Fix.**

```sh
npx holy-time-is-money audit --logs ci-logs/
```

The audit reads three sources and keeps them apart in its report:

| Source | Finds | Carries a cost? |
|---|---|---|
| the ledger | repeats on identical input, time inside red runs, kills by a time limit, labels that pass and fail on the same input | yes, in seconds |
| logs (`--logs`) | caches with 0 hits or 0 stores, time-limit kills | counts |
| configuration and scripts | fixed timeouts, long sleeps, clean builds, missing caches, missing concurrency groups, blanket retries | **no** |

The shape of the report, abridged:

```
MEASURED: from your ledger and logs, ranked by wall time

 1. runs killed by a time limit  (timeout-kill)
    cost: 25m 00s  (~50m 00s per week at this rate)
    - deep-check: 1 kill (rc=124)
    ...
NOT MEASURED: patterns in configuration; where to look, not what you will save

 6. fixed timeout around a command  (fixed-timeout)
    cost: [high] 3 places
    - scripts/gate.sh:2  timeout 1500 ./deep-check
```

The split is deliberate. A `sleep 120` in a script that runs once a month
costs nothing worth fixing. The same line in a loop that runs four hundred
times a day is your largest item. The configuration cannot tell you which;
only the ledger can. Findings without a ledger are a list of places to
look.

For agents and scripts there is a one-line form:

```
$ npx holy-time-is-money audit --one-line
NOT OK audit findings=7 measured=2 top=timeout-kill at deep-check: 1 kill (rc=124)
```

**Minimal example.** [`examples/08-wall-ledger/waste_report.sh`](../examples/08-wall-ledger/waste_report.sh)
ranks repeats, kills and red time from a ledger in 25 lines of awk.

## Ranking waste per week

**Problem.** A list of findings invites working on the most interesting one.

**Fix.** Rank by wall time per week, and work from the top.

- **Per week**, because a day is noisy and a month hides what changed.
- **Wall time**, not CPU time. Nobody waits for CPU seconds.
- **Count what waits.** An hour of an idle machine and an hour of an agent
  waiting for that machine are different costs. Record which one a number is.
- **Do not add up overlapping items.** A killed run that was also a repeat
  appears in two findings. The sum of all findings is an upper bound, not a
  total.
- **Do not extrapolate from too little.** The audit prints a per-week rate
  only when the ledger covers at least a day.

Our own first ranking, from a sweep of three days of logs
([field notes](field-notes.md)): queue waits for one machine first, by a wide
margin; then red runs that ran to the end; then repeats on identical
commits. Fixed timeouts and the dead cache, the two items that had prompted
the sweep, were real but smaller.

## Before/after proof for every fix

**Problem.** A fix is declared a success because it should be faster.

**Fix.** The same measurement, before and after, from real runs. Report it
in one line:

```
SPEEDUP: <where>  <before> -> <after>  (<how measured>, <n> runs)
```

```
SPEEDUP: ui edit loop  128 s -> 4.5 s per change  (edit to screenshot, same machine, hot reload vs full build)
SPEEDUP: page gate cache  after: not measured  (fix deployed; proof = second run on the same commit shows hits > 0)
```

Rules for the number:

- **Real runs, not a benchmark built for the occasion.** The ledger already
  has the before.
- **Same conditions.** Same machine, same input size, comparable load.
- **"Not measured" is a valid value.** It is the only honest one until the
  after-runs exist. An estimate labelled as a result is worse than no number.
- **Say what the number is.** One run or twenty, median or best case.

Every number in this repository follows these rules. Where we have a
baseline and no after-number yet, the text says "not measured".

## Guard the saving

**Problem.** Savings decay. A cache key gains a timestamp in an unrelated
refactor. A clean step is added back "temporarily". Nothing fails; the time
comes back; the next audit finds the same item.

**Fix.** Each saving gets a check that fails when the saving disappears.

| Saving | Guard |
|---|---|
| a cache | run twice in CI, assert hits on the second run (`cache-doctor --twice`) |
| pass reuse | a test that an unchanged input is skipped, and a changed one is not |
| no fixed timeouts, no long sleeps | `audit --fail-on high` in CI |
| a fast edit loop | its wall time in the ledger, looked at weekly |
| fewer kills, fewer repeats | `audit --fail-on measured` on the ledger, weekly |

**Minimal example.**

```yaml
- run: npx holy-time-is-money cache-doctor --twice -- ./run-page-tests.sh
- run: npx holy-time-is-money audit --fail-on high
```
