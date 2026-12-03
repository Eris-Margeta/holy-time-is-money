# Examples

Nine small examples. Each is short enough to read in a few minutes, has no
dependencies beyond bash, Python 3 and Node, and comes with a `check.sh`
that runs it and asserts the behaviour it claims.

```sh
./run-all.sh        # one line per example, about 50 seconds in total
./run-all.sh -v     # with each check's output
bash 02-content-hash-cache/check.sh    # one example
```

| Example | Chapter | What the check proves |
|---|---|---|
| [01-wait-active](01-wait-active) | [watching](../docs/watching.md#activity-based-timeouts) | an idle command is killed at the limit; a working one runs past it and keeps its exit code; a spinning one is stopped at the hard cap |
| [02-content-hash-cache](02-content-hash-cache) | [tests](../docs/tests.md#content-hash-caches) | run 2 is all hits; one edit is one miss; red is never stored; a broken write path shows as `hits=0` on run 2 |
| [03-pass-reuse](03-pass-reuse) | [tests](../docs/tests.md#per-sha-pass-reuse) | identical inputs are skipped; a docs-only commit does not rerun backend tests; a toolchain change does; red is never skipped |
| [04-fail-fast](04-fail-fast) | [tests](../docs/tests.md#fail-fast-across-shards) | the red verdict arrives when the first shard fails, not when the last one ends |
| [05-single-test-first](05-single-test-first) | [tests](../docs/tests.md#single-test-reproduce-loop) | the single-test loop answers faster than the suite; the suite runs once, after the fix |
| [06-event-wait](06-event-wait) | [watching](../docs/watching.md#event-waits-instead-of-sleeps) | a change is noticed when it happens; without one, the wait ends at the maximum |
| [07-one-line-watch](07-one-line-watch) | [watching](../docs/watching.md#token-cheap-watching) | two detached jobs are watched by reading two lines |
| [08-wall-ledger](08-wall-ledger) | [measure first](../docs/measure-first.md) | repeats, red runs and kills are ranked from a ledger of real runs |
| [09-flaky-evidence](09-flaky-evidence) | [tests](../docs/tests.md#flaky-test-quarantine-with-evidence) | stable, broken and flaky tests are told apart by counting |

Notes:

- The timings the checks print are properties of these small programs on
  the machine that ran them. They show the mechanism works. They are not
  measurements of anyone's pipeline.
- `01-wait-active` reads `/proc` and is skipped outside Linux; the CLI's
  `wait-active` covers macOS. `04-fail-fast` needs bash 5.1+ and `setsid`,
  and is skipped without them.
- The scripts stop only process groups they started themselves and write
  only to temporary directories.
- These are reference versions, kept short. The CLI commands of the same
  name handle more edge cases.
