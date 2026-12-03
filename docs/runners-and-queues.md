# Tools, runners and queues

When many agents share few machines, the largest line in the ledger is often
neither building nor testing. It is standing in a queue.

On our fleet, one Mac served every agent that needed an iOS build. In a
3-day window we measured 544 waits for it, 92 hours in total: median 290
seconds, maximum 4,838 seconds. A two-minute probe once waited 80 minutes
behind full builds. In the same window, the machine's CPU was below 25%
during 22.6% of the sampled minutes in which a job held one of its slots.

- [Do not create the queue](#do-not-create-the-queue)
- [Slots sized by measured headroom](#slots-sized-by-measured-headroom)
- [Release idle-held slots](#release-idle-held-slots)
- [CI caches on your own runners](#ci-caches-on-your-own-runners)
- [Warm vs ephemeral machines](#warm-vs-ephemeral-machines)

## Do not create the queue

**Problem.** Work is started faster than the scarce machine can serve it.
Every job launched beyond its capacity adds queue time to every other job,
and an expensive agent waits behind each one.

**Measure it.** Log every wait: when a job asked for the machine, when it
got it. The ledger does it if you time the acquisition separately from the
work:

```sh
npx holy-time-is-money time --label mac-slot-wait -- ./acquire-slot.sh
npx holy-time-is-money time --label ios-build     -- ./build.sh
```

Sum `mac-slot-wait` per day. If it rivals the work itself, the queue is your
largest cost.

**Fix.** In order of cost:

1. **Launch less at once.** The cheapest fix is at the source: the
   orchestrator caps how many jobs that need the scarce machine are in flight
   at all. Jobs that cannot start are not queued against it; they do other
   work first, or are not started.
2. **Cancel superseded work.** A new push to a branch makes the run on the
   previous push worthless. On hosted CI this is one key:

   ```yaml
   concurrency:
     group: ${{ github.workflow }}-${{ github.ref }}
     cancel-in-progress: true
   ```

   `audit` flags workflows without it. Keep it off for release and deploy
   workflows, where stopping half-way is worse than finishing.
3. **Take work off the scarce machine.** Lint, unit tests of platform-neutral
   code, documentation builds and static analysis rarely need the scarce
   machine. Only the step that does should queue for it.
4. **Short before long.** A two-minute probe behind a twenty-minute build
   waits twenty minutes; the build behind the probe waits two. Give short
   jobs priority, or a slot of their own.
5. Only then: **more capacity** (next section).

**Minimal example.** A cap at the source, with `flock` as the counter:

```sh
# At most 2 jobs that need the scarce machine are in flight. A third does not queue: it is told to wait its turn.
for n in 1 2; do
  exec {fd}> "/tmp/mac-lane.$n"
  if flock --nonblock "$fd"; then exec ./job-that-needs-the-mac.sh; fi
done
echo "both lanes busy: do something else first"; exit 75
```

## Slots sized by measured headroom

**Problem.** The number of parallel slots on a machine was chosen once, by
guess. Too few: the machine idles while jobs queue. Too many: jobs thrash,
all get slower, and timeouts start killing them.

**Measure it.** Sample the machine while slots are held: CPU, memory
pressure, and how many slots are in use, once a minute, into a log. Then the
question "could it have taken one more job?" has an answer for every minute
of the day.

**Fix.** Keep a small fixed number of slots, and grant **one more only while
there is measured headroom**. Ours: a third slot is allowed only while the
last three per-minute CPU samples are all fresh and all below 35%.

- **Several samples, all fresh.** One low sample is a compiler between two
  phases. A stale sample is not a measurement.
- **Check memory as well as CPU.** A machine at 20% CPU with no free memory
  has no headroom.
- **The extra slot is opportunistic.** It is the first to be refused when
  load rises. It never becomes the baseline.

**Minimal example.**

```sh
# headroom.sh: exit 0 if one more job fits. Samples are "epoch cpu%" lines, one per minute.
now=$(date +%s)
tail -n 3 cpu-samples.log | awk -v now="$now" '
  { n++; if (now - $1 > 200 || $2 >= 35) bad = 1 }
  END { exit !(n == 3 && !bad) }'
```

Our result so far: the headroom slot is deployed; its effect on queue time is
**not measured** yet. The baseline above is what it will be compared with.

## Release idle-held slots

**Problem.** A job takes an exclusive slot for its whole duration, but only
part of that duration loads the machine. A simulator boots. A script waits
for screenshots. A test tail sits in a sleep. The machine idles; the queue
does not move.

**Measure it.** Per held slot, per minute: is the machine busy? On our
fleet, 1,095 of 4,851 sampled slot-minutes had CPU below 25%. The worst
single cases: a test run idle for 39 of its 175 minutes, a probe idle for 37
of 45.

**Fix.**

1. **Measure first** (above). The sampling log is the deliverable; without
   it nobody knows which jobs hold slots idle.
2. **Tell the holder.** When a slot has been below a threshold for several
   minutes (ours: below 15% CPU for 5 minutes), notify whoever holds it.
   Often the job is finished and something forgot to release.
3. **Hold the slot for the phase that needs it.** Acquire for the build,
   release, acquire again for the tests. Run idle-heavy tails (waiting for
   uploads, processing, review states) outside the slot.
4. **Release in a trap**, so a crash or a kill does not leave the slot held.

Do not release on a single low sample. A once-a-minute reading below 25%
can fall into the gap between two compile phases.

**Minimal example.**

```sh
with_slot() {  # with_slot <command...>: hold a slot only while the command runs
  exec 8> /tmp/build-slot.lock; flock 8
  "$@"; local rc=$?
  flock --unlock 8; return $rc
}
with_slot ./build.sh             # needs the machine
./wait-for-processing.sh         # minutes of polling: no slot held
with_slot ./run-ui-tests.sh      # needs the machine again
```

Our status: the measurement and the idle notice are in place; phase-based
release is **not done**, so there is no after-number.

## CI caches on your own runners

**Problem.** A self-hosted runner has fast local disks and stays up between
jobs, yet each job downloads dependencies, toolchains and base images as if
it were on a fresh hosted machine. Or the other way round: a cache action
uploads and downloads gigabytes to remote storage from a machine where the
files could simply have stayed on disk.

**Measure it.** In job logs, time the setup steps (install, restore cache,
pull images) against the steps that do the work. Then run
`cache-doctor` over the logs: a key that embeds the commit id shows up as
`NEVER HITS`, saved on every run and restored on none.

```sh
npx holy-time-is-money cache-doctor ci-logs/
npx holy-time-is-money audit        # flags setup steps with no cache at all
```

**Fix.**

- **Key on the lockfile and the toolchain**, never on the commit.
- **Keep it local when the runner is persistent.** A cache directory on the
  runner's own disk, shared by all jobs, costs no transfer time. Use the
  package manager's own store (npm, pip, Cargo, Gradle, CocoaPods) pointed
  at that directory.
- **Make concurrent use safe.** Content-addressed stores are. A directory
  that jobs write in place is not; give each job its own copy-on-write
  clone or its own output directory.
- **Cap and prune.** A size limit per cache and a scheduled prune. A full
  disk stops every job on the runner.
- **Check it.** The run-twice test, per cache.

**Minimal example.**

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 20
    cache: npm                 # keyed on package-lock.json by the action
- run: npm ci
```

On a persistent runner of your own, the equivalent is one line of
environment (`npm_config_cache=/var/cache/ci/npm`) and no transfer at all.

## Warm vs ephemeral machines

**Problem.** An ephemeral runner (a fresh VM or container per job) starts
clean and therefore cold: no dependency cache, no build cache, no pulled
images, no booted simulator. A warm runner keeps all of that and
accumulates state: leftover processes, full disks, files from the previous
job. Teams pick one for a good reason and then pay the other's cost
without measuring it.

**Measure it.** Time from "job assigned" to "first line of real work", per
runner type. That number is the price of cold. For warm runners, count
failures that disappear on a clean machine. That is the price of state.

**Fix.** Choose per job, not per fleet:

| Job | Better on | Because |
|---|---|---|
| edit-loop builds, incremental tests | warm | the cache is the point |
| release builds, security-sensitive jobs, anything used as evidence | ephemeral, or warm with a clean checkout and no reused outputs | reproducibility is the point |
| jobs from untrusted sources | ephemeral | isolation is the point |

And narrow the gap from both sides:

- **Make ephemeral less cold.** Bake toolchains and base dependencies into
  the image. Mount a read-only or content-addressed cache volume.
- **Make warm less dirty.** One working copy per job, removed afterwards.
  Kill only the process groups the job started. Prune caches on a schedule.
  Check free disk before a job, not after it fails.

**Minimal example.** A pre-job check for a warm runner:

```sh
free_gb=$(df -Pk /var/cache/ci | awk 'NR == 2 { print int($4 / 1048576) }')
[ "$free_gb" -ge 20 ] || { echo "NOT OK runner: ${free_gb} GB free, need 20"; exit 75; }
```

We run warm runners of our own and have not measured them against ephemeral
ones. The table is practice and reasoning, not a benchmark.
