# Tests

Most test time is spent re-proving things that were already proven. A suite
runs again on a commit it has already passed. Four shards keep running after
the fifth has failed. Eleven hundred pages are re-tested because one changed.
A ten-minute suite is run three times to check a one-line fix.

Each section below has the same shape: the problem, how to measure it, the
fix, and a minimal example you can run.

- [Content-hash caches](#content-hash-caches)
- [The cache that never stores](#the-cache-that-never-stores)
- [Per-SHA pass reuse](#per-sha-pass-reuse)
- [Changed-path selection](#changed-path-selection)
- [Single-test reproduce loop](#single-test-reproduce-loop)
- [Fail-fast across shards](#fail-fast-across-shards)
- [Flaky-test quarantine with evidence](#flaky-test-quarantine-with-evidence)

## Content-hash caches

**Problem.** A suite checks many independent items: pages, files, packages,
fixtures. Between two runs, almost none of them changed. All of them are
checked again.

**Measure it.** Count items checked per run against items changed per run.
If a typical change touches 3 of 1,000 items and the suite checks 1,000, the
suite is doing about 330 times the necessary work.

**Fix.** Cache the verdict per item, keyed by content. The key decides
whether the cache is safe, so build it from everything that can change the
verdict and nothing else:

| In the key | Why |
|---|---|
| the item's bytes (as built, not its source path or timestamp) | the thing being judged |
| the code of the check | a new rule must re-judge every item |
| versions of the tools the check uses | a browser or compiler upgrade can change the verdict |
| configuration the check reads | same |

| Never in the key | Why |
|---|---|
| timestamps, run ids, commit ids | they change when nothing relevant did: the cache never hits |
| absolute paths, host names | the cache stops working on the next machine |

A key built this way cannot go stale: if anything that matters changes, the
key changes, and the old entry is simply never looked up again. There is no
invalidation step to forget.

Three more rules:

1. **Store only greens.** A failure must be seen again on the next run.
2. **Write atomically** (write to a temporary name, then rename), so parallel
   shards never read half an entry.
3. **Print `hits= misses= stored=` on every run.** See the next section for
   why this is not optional.

**Minimal example.** [`examples/02-content-hash-cache`](../examples/02-content-hash-cache)
is a 45-line cache and a stand-in suite of 25 pages. Its check runs the suite
cold, warm, with one page edited, with one page red, and prints the counters
each time:

```
PASS run 1 (cold)          : page cache hits=0 misses=25 stored=25
PASS run 2 (nothing changed): page cache hits=25 misses=0 stored=0
PASS one page edited        : page cache hits=24 misses=1 stored=1
```

## The cache that never stores

**Problem.** A cache that does nothing does not fail. Every run is green.
Every run is also as slow as if the cache did not exist, and since it was
always that slow, nobody notices.

This is not hypothetical. Our own site gate had a per-page result cache whose
write path sat behind a condition that was never true, with a `catch` that
swallowed the evidence. Every run printed `hits=0 stored=0` for six suites.
We measured about 10 of 13+ minutes per gate run spent re-testing unchanged
pages. Nothing was red, so nothing drew attention to it.

**Measure it.** Read the counters.

```sh
npx holy-time-is-money cache-doctor ci-logs/
```

```
NEVER STORES  squeeze cache  hits=0 misses=4900 stored=0
              4900 misses, 0 hits and 0 entries stored over 2 run(s): the write path is not working
OK            routes cache  hits=185 misses=185 stored=185
              hit rate 50% over 2 run(s)
```

`cache-doctor` reads any line with `hits=` and `misses=` or `stored=`, plus
the cache lines of GitHub Actions, Turborepo, Nx, Gradle, Bazel, ccache and
sccache. Each log file is one run. The verdicts:

| Verdict | Meaning | Usual cause |
|---|---|---|
| `NEVER STORES` | misses, no hits, 0 entries written | the write path is broken or disabled |
| `NEVER HITS` | no hits across two or more runs | something volatile in the key (commit id, timestamp, absolute path), or the restore step is missing |
| `COLD` | one run, only misses | not enough to judge; look at a second run |

If a cache prints no counters, that is the first thing to fix. A cache you
cannot observe is a cache you cannot trust to be working.

**Fix.** Repair the write path or the key. Then add the test that would have
caught it:

> Run twice on unchanged inputs. The second run must have hits, and must
> store nothing new.

```sh
npx holy-time-is-money cache-doctor --twice -- ./run-page-tests.sh
```

It exits 1 when run 2 has no hits (nothing is reused) or stores new entries
(part of the key changes between identical runs). Put it in CI. A cache
without this test rots silently.

**Minimal example.** The same example directory has a `BROKEN_WRITE=1` mode
that reproduces the bug: the suite stays green, the counters say
`hits=0 misses=25 stored=0` on the second run, and the run-twice assertion
is the only thing that fails.

## Per-SHA pass reuse

**Problem.** CI runs again on a commit it has already passed: a retry after
an unrelated failure, a rebase that produced the same tree, a second trigger
for the same push, an agent that reruns "to be sure".

**Measure it.** Record every run with an input key, then count runs that came
after a green run with the same label and key.

```sh
npx holy-time-is-money time --label ci-full -- ./ci.sh   # every run
npx holy-time-is-money audit                             # after a few days
```

In a 3-day window on our fleet, 13 commits ran more than once, for 7.9 hours
of repeated wall time.

**Fix.** A green marker per job, keyed on the job's inputs:

```
key = job name + content hash of the files the job reads + toolchain id
```

If the marker exists, skip the job and say so. Details that matter:

- **Key on content, not on the commit id.** The commit id changes on a rebase
  or an amended message even when no file did. Git's tree id, or hashes of
  the files the job reads, do not. ("Per-SHA" is the usual name; a per-tree
  or per-input key is what you actually want.)
- **Include the toolchain.** Otherwise a compiler upgrade is served the old
  greens.
- **Never store red.**
- **Release and evidence runs bypass it.** Provide `--no-cache` and use it for
  anything that gates a release or is shown to a person as proof.
- **Prune by age** (we use 14 days) so markers do not grow without bound.

**Minimal example.** [`examples/03-pass-reuse/green_cache.sh`](../examples/03-pass-reuse/green_cache.sh)
is the whole mechanism in 40 lines of shell. Its check builds a throwaway
repository and shows a skip on identical inputs, a rerun after an edit, no
rerun after committing the same bytes, a rerun after a toolchain change, and
that a red job is never skipped.

Our after-number for extending this to every rerun path: **not measured**.

## Changed-path selection

**Problem.** A change to documentation runs the backend build, the backend
tests and the replay suite. None of them read the files that changed.

**Measure it.** For each job, count runs where none of the files it depends
on were in the diff. On our fleet: 30 backend-language jobs (2.3 hours) in
3 days ran with no backend source or lockfile change.

**Fix.** Give every job the list of paths it depends on, and skip the job
when the change does not touch them.

- Hosted CI: `paths:` filters on the trigger, or a changed-files step that
  sets job conditions.
- Your own runner: the input list of the pass-reuse key already does this.
  A job whose inputs did not change keeps its key and is skipped, whatever
  else the commit touched. One mechanism covers both cases.

Keep the selection honest:

- **Declare dependencies generously.** A job that reads a shared config file
  depends on it. A wrongly skipped job is worse than a slow one.
- **Keep exclusions narrow.** "Skip everything for `*.md`" breaks the day a
  markdown file is an input (a linted README, a doc test).
- **Run everything on a schedule** (nightly, or before a release) as a net
  under the selection.

**Minimal example.** In [`examples/03-pass-reuse`](../examples/03-pass-reuse),
the "docs-only commit does not rerun backend tests" step.

Our after-number for extending selection to the backend jobs: **not measured**.

## Single-test reproduce loop

**Problem.** One test fails inside a ten-minute suite. The fix is one line.
To see whether it worked, the whole suite runs again. It did not work; the
suite runs again. We lost 40 minutes on one task this way, to three full
reruns, before a loop detector stopped it.

**Measure it.** In the ledger, look for the same label going red several
times in a row within an hour, each run at full-suite length.

**Fix.** A rule, not a tool:

> Reproduce the failure with the single-test filter. Iterate on that one
> test until it is green. Then run the full suite once.

Every test runner has the filter: `pytest path::test_name`, `jest -t`,
`cargo test name`, `go test -run`, `xcodebuild -only-testing:`. The loop
costs seconds per iteration instead of minutes, and the full suite is paid
for once.

For agents, write the rule where the agent will read it (the skill and the
`AGENTS.md` section in this repository both carry it). Agents rerun whole
suites by default because that is what the project's "test" command does.

**Minimal example.** [`examples/05-single-test-first`](../examples/05-single-test-first):
a 12-test suite at 0.25 s per test with one failing test. The check times the
full-suite way against the single-test loop.

## Keep slow UI tests out of the edit loop

A fast rebuild does not make a fast loop when every edit is checked with a UI
test. Measured on one iOS app: hot reload took about 5 s from save to
screenshot, a small rebuild 6 s, and one UI test 120 to 170 s. Workers ran that
test after almost every edit, so the test was the loop.

- **Iterate on the running app.** Edit, reload, look at the result. No UI test.
- **Write UI tests with the change, run them in one batch**: the affected ones
  at a natural break, the full suite once before a release.
- **Keep one warm workspace per working session.** A new workspace per change
  paid about 290 s before its first test started.
- **Split off what needs no device.** Logic tests that also run on a plain
  server answer in seconds and do not queue for a scarce machine.
- **Select whole classes, not long lists of methods**, when the runner restarts
  for every listed test (5 to 6 s each in this case).
- **Do not repair tests for a feature that is about to be removed.**
- **Report the state honestly**: "ready to look at" means built and seen. Say
  that the UI tests are still pending.

Split the time before you optimize. In the same project testing took 57 % of
machine time, waiting for a machine 28 %, and building only 9 %: a faster
compiler would have changed little.

## Fail-fast across shards

**Problem.** One shard fails after two minutes. Four sibling shards run for
twenty more. The run cannot go green any more; the only open question is how
long until it says so.

**Measure it.** Compare the wall time of red runs with the time of the jobs
that actually failed. On our fleet, 55 of 132 local CI runs ended red and
took 16.6 hours of wall time. The failed jobs themselves accounted for 1.8
hours. The rest was siblings finishing.

**Fix.**

1. **Stop siblings at the first gating failure.** Run each shard in its own
   process group and signal the groups you started. Never kill by name.
2. **Order by cost and history.** Cheap checks first, and checks that have
   recently been red first. Lint and type checks before the browser suite.
3. **Keep an off switch.** `--no-fail-fast` for when you want the complete
   list of failures in one run (before a large refactor lands, for example).

On hosted CI, matrix `fail-fast` is usually on by default; the audit flags
places where it was turned off.

**Minimal example.** [`examples/04-fail-fast/failfast.sh`](../examples/04-fail-fast/failfast.sh):
four shards, one fails after 1 s, the others would run 6 s. With fail-fast
the red verdict arrives after about 1 s; with `--no-fail-fast`, after 6.

Our after-number for the CI runs above: **not measured**.

## Flaky-test quarantine with evidence

**Problem.** A test that sometimes fails costs three ways: the rerun, the
investigation of a failure that is not real, and the habit of rerunning red
instead of reading it. The common answer, a blanket retry around the suite,
hides the flaky test, and multiplies the run time of every real failure by
the retry count.

**Measure it.** Flaky has a precise meaning: **the same input gave different
results.** That is observable.

- From the ledger: `audit` reports labels that both passed and failed on an
  identical input key (`flaky-evidence`).
- Directly: run the single test N times on an unchanged tree and count.

**Fix.** Quarantine with evidence, and with an end date.

1. **Establish it.** Pass and fail on identical input, with counts. A test
   that fails every time is broken, not flaky: fix it, do not quarantine it.
2. **Record it.** Test id, date, pass/fail counts, input key. One line.
3. **Quarantine it.** The test still runs and still reports, but does not
   gate. Retries, if you use them, apply only to quarantined tests.
4. **Set a date.** A quarantined test is fixed or deleted by then. A
   quarantine list that only grows is a list of tests you no longer have.

**Minimal example.** [`examples/09-flaky-evidence/flaky_evidence.sh`](../examples/09-flaky-evidence/flaky_evidence.sh)
runs one test N times and prints one of:

```
test_login STABLE-GREEN pass=9 of 9
test_export STABLE-RED fail=9 of 9 (broken, not flaky: fix it, do not quarantine it)
2026-12-04 test_checkout FLAKY pass=6 fail=3 of 9 input=1f0c9a7be2d4
```

Only the last kind is appended to the quarantine file.

We have not measured the effect of quarantine on our own rerun counts.
