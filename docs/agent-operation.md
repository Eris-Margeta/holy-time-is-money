# Agent operation

The other chapters are about machines. This one is about the agent itself:
what it reads, what it reruns, how many of it there are, and which model it
is. These are habits rather than tools, and they apply in every repository.

An agent has two costs a build server does not. Its attention is its
context: everything it reads displaces something else. And it is billed
while it waits.

- [No duplicate parallel agents](#no-duplicate-parallel-agents)
- [The lowest model that can do the job](#the-lowest-model-that-can-do-the-job)
- [Read budgets for big logs](#read-budgets-for-big-logs)
- [Rerun minimisation](#rerun-minimisation)
- [Not giving up early](#not-giving-up-early)
- [Script hygiene that prevents reruns](#script-hygiene-that-prevents-reruns)

## No duplicate parallel agents

**Problem.** Parallel agents are cheap to start, so the same question gets
asked twice. Two agents each read the same large files to find the same
fact. Or an orchestrator delegates a check to a helper and then, impatient,
runs the check itself as well.

**Measure it.** Per task, list what each agent read. Files read by more than
one agent for the same purpose are duplicated cost. So is any check that was
both delegated and run by the delegator.

**Fix.**

- **One scout, one facts file.** One agent does the lookup and writes a short
  file of findings with pointers (path, line). Every other agent reads the
  facts file, not the sources.
- **Before starting an agent, check what is already running.** A list of
  live tasks with one line each is enough.
- **Delegated means delegated.** Once a check is handed off, wait for its
  result. Running it yourself in parallel pays twice and produces two
  answers to reconcile.
- **Keep a helper lane free.** If small checks have to queue behind large
  jobs, the main agent will do them itself and fill its context. Let
  scouts, judges and watchers run outside the caps that limit heavy work.
- **Parallelise independent work only.** Two agents editing the same files,
  or one waiting on the other's output, are not parallel. They are a queue
  with merge conflicts.

**Minimal example.** A facts file a scout leaves for the others:

```
# facts: where the retry logic lives (scout, 2026-12-04)
- retries are configured in src/http/client.ts:41 (maxRetries = 3)
- the only caller that overrides it: src/sync/worker.ts:118 (maxRetries = 0)
- no retry in the upload path: src/upload/put.ts has its own fetch at :27
- tests: test/http/client.test.ts covers 429 and 503; nothing covers timeouts
```

Four lines replace four agents each reading four files.

## The lowest model that can do the job

**Problem.** Every step runs on the largest model, because the task as a
whole needed it. Most steps of most tasks are searching, reading, summarising
a log, or applying a mechanical change. A larger model does these no better,
slower, and at a higher price.

**Measure it.** Tag each delegated step with the model that ran it and
whether its result was accepted or had to be redone. A step that a smaller
model completes with the same acceptance rate was overpaid on the larger one.

**Fix.**

- **Route by step, not by task.** Decide per delegated step.
- **Start at the bottom.** Smallest model first for search, extraction, log
  summaries, formatting and mechanical edits. Move up only when it fails,
  and record why.
- **Make moving up a decision.** Require a one-line reason for anything
  above the default tier. The reason is the data that tells you later
  whether the routing is right.
- **Spend the large model where it changes the outcome:** design, hard
  debugging, review of consequential changes, writing people will read.

**Minimal example.** A routing line on each delegated step:

```
step: find every caller of parseConfig          tier: small
step: summarise why the nightly e2e went red    tier: small
step: apply the rename across 40 files          tier: small
step: design the cache key for the page gate    tier: large   why: correctness of every later hit depends on it
```

We route this way. We have not measured the saving, and the right tiers
depend on the models you have.

## Read budgets for big logs

**Problem.** A command prints 4,000 lines. The agent wanted to know whether
it passed. All 4,000 lines are now in its context, where they cost money on
every later turn and crowd out the code it was working on.

**Measure it.** Bytes returned per tool call. Anything over a few kilobytes
that was not a deliberate read of a source file is a candidate.

**Fix.**

- **Unknown output size goes to a file.** Then ask the file questions:

  ```sh
  npx holy-time-is-money time --quiet --label build -- make all
  grep -c 'warning:' .htim/logs/build-*.log
  grep -n -m 5 'error' .htim/logs/build-*.log
  tail -n 12 .htim/logs/build-*.log
  ```

- **Read files in slices.** Find the line with a search, then read the 40
  lines around it.
- **Delegate big reads.** A helper on a small model reads the log and
  returns the conclusion: three lines, with file and line references.
- **Enforce a budget.** A hard cap per tool result (ours is 4 kB) turns the
  rule from a good intention into something that fails loudly.
- **Tools should answer in one line.** `OK` / `NOT OK` plus the one fact
  that matters, with the detail in a file. Build your own scripts that way;
  `audit --one-line` is an example.

**Minimal example.**

```
$ npx holy-time-is-money time --quiet --label e2e -- npm run e2e
NOT OK e2e rc=1 wall=3m 12s log=.htim/logs/e2e-2026-12-04T10-02-11-000Z.log
  ✖ checkout › applies the discount
    Expected: 180
    Received: 190
```

Under 300 bytes, and it is the part of the log the agent needed.

## Rerun minimisation

**Problem.** Rerunning is the agent's reflex: after an edit, after a doubt,
after reading a report it did not trust. Each rerun of a long check is paid
in wall time, in queue time for everyone else, and in tokens while waiting.

**Measure it.** In the ledger: runs of the same label per hour, and how many
had the same input key as a previous green (`audit` reports these as
`repeat-on-identical-input`).

**Fix.** Four rules for the agent.

1. **Say what changed.** Before rerunning anything that takes more than a
   minute, state what has changed since its last result. If the answer is
   "nothing", do not run it. Reuse the result.
2. **Smallest check that can fail.** One test, one file, one package. See
   [single-test reproduce loop](tests.md#single-test-reproduce-loop).
3. **Full run once, at the end.** As evidence, not as a debugging tool.
4. **Fix all known failures before the next run.** A run that reports three
   failures deserves three fixes and one rerun, not three reruns.

And one for the system: make the rerun cheap when it does happen
([pass reuse](tests.md#per-sha-pass-reuse), [content caches](tests.md#content-hash-caches)).

**Minimal example.** What the agent writes before a rerun:

```
last result: unit-tests RED (1 failure: test_discount_is_a_percentage), tree 4be1…
changed since: pricing.py line 12 (percent applied as a factor)
next: run that one test. Full suite after it is green.
```

## Not giving up early

**Problem.** The mirror image of the needless rerun. An agent reports
failure because a check was "still queued" or "still running" when it looked.
The work was fine. Now the task is marked failed, someone has to notice,
and the whole thing starts again.

**Measure it.** Count results whose reason is a state ("queued", "running",
"timed out waiting") instead of an outcome.

**Fix.** "Still running" is not a result. Long work runs detached from the
agent's turn; the agent waits on its result line in bounded steps, for as
long as the work is active ([token-cheap watching](watching.md#token-cheap-watching)),
and reports what actually happened. The limit that ends a run belongs to
the run ([activity-based timeouts](watching.md#activity-based-timeouts)),
not to the patience of whoever is watching.

**Minimal example.**

```sh
until npx holy-time-is-money wait-file results/inbox --timeout 9m; do
  echo "still running; waiting"       # one short line per 9 minutes, not a log tail
done
tail -n 1 results/inbox
```

## Script hygiene that prevents reruns

**Problem.** A run script's exit code is the exit code of its last command.
Ours ended with a cleanup step, shutting down a simulator. On a simulator
that was already shut down, that command exits non-zero. Four of four test
runs had passed; the script reported failure three times; the agent reran
the whole thing each time until a loop detector stopped it.

**Measure it.** Look for red runs whose logs show every test passing.

**Fix.**

- **Compute the verdict explicitly** from the results, and exit with it.
- **Cleanup never decides the outcome:** `cleanup || true`, or in a trap.
- **Print the verdict as the last line**, in a fixed form a watcher can
  match.

**Minimal example.**

```sh
./run-tests.sh > test.log 2>&1; rc=$?
failures=$(grep -c '^FAIL' test.log)
shutdown-simulator || true                     # cleanup cannot turn green into red
if [ "$rc" -eq 0 ] && [ "$failures" -eq 0 ]; then echo "OK tests"; exit 0; fi
echo "NOT OK tests rc=$rc failures=$failures"; exit 1
```
