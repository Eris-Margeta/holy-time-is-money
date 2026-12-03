# The rules

The method on one page. Each rule links to the chapter that explains it.

## Nine rules

1. **Measure first.** One ledger line per slow run. Rank by wall time per
   week. Work from the top. → [measure-first](measure-first.md)
2. **Every wait has a soft limit.** Extend while the process tree is active;
   stop when idle or at the hard cap. Keep the hard cap.
   → [watching](watching.md#activity-based-timeouts)
3. **Every cache prints `hits / misses / stored`** and has a test that runs
   twice and asserts hits on the second run.
   → [tests](tests.md#the-cache-that-never-stores)
4. **Cache keys are content hashes of inputs plus tool versions.** Red is
   never cached. Evidence runs bypass caches.
   → [tests](tests.md#content-hash-caches)
5. **Fast loop for iterating, real build for evidence.** The fast path never
   produces proof. → [builds](builds.md#full-builds-only-for-proof)
6. **Fail fast.** Cheap and recently-red checks first; stop siblings at the
   first gating failure. → [tests](tests.md#fail-fast-across-shards)
7. **Wait on events, not on the clock.** Poll state files; block on a
   one-line inbox; never tail logs into context.
   → [watching](watching.md#event-waits-instead-of-sleeps)
8. **One failing test first, one full run after.** Before any rerun, say
   what changed. → [agent operation](agent-operation.md#rerun-minimisation)
9. **Measure the queue before adding capacity.** Queue wait and idle-held
   time of any scarce machine, per day.
   → [runners and queues](runners-and-queues.md)

And one for whoever notices: report a slow loop as
`SPEEDUP: <where> <cost now> -> <fix>`, fix it if it is yours, and prove it
with before/after wall time from real runs.

## What is never traded for speed

| Never | Because |
|---|---|
| a stale hit | a wrong green is worse than a slow one. If in doubt, the key is too small |
| evidence from a fast path | what a person signs off, and what ships, comes from a real full run |
| a cached failure | red must be seen again |
| the hard cap | activity is not progress |
| other people's processes | stop only the process groups you started |
| a number you did not measure | "not measured" is a valid result; an estimate presented as one is not |

## Checklist for a repository

```
[ ] slow commands are wrapped with `time --label`; the wait for any scarce machine has its own label
[ ] `audit` has been run with the ledger and CI logs; the top three items are known
[ ] no `timeout N <long step>` without a reason; long steps use an activity-based limit
[ ] no `sleep N` >= 30 s in a polling loop
[ ] every cache prints its counters; `cache-doctor --twice` runs in CI for each
[ ] a job that passed on identical inputs is skipped; release runs bypass the skip
[ ] jobs declare the paths they depend on; a full run happens on a schedule
[ ] gating runs fail fast; cheap checks run first
[ ] there is a fast edit loop, and a separate, real build for proof
[ ] superseded CI runs are cancelled; every job has a hard timeout
[ ] flaky tests are quarantined with pass/fail counts and an end date; no blanket retries
[ ] agents: skill or AGENTS.md section installed (`init`); logs go to files; results are one line
```

## When not to bother

- Nobody waits for it.
- The whole loop is already under a minute.
- You cannot measure it and are not willing to start.

Optimising something nobody waits for is waste too.
