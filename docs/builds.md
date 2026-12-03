# Builds

A build answers one of two questions. "Did my edit do what I meant?" is asked
hundreds of times a day and needs an answer in seconds. "Is this the artifact
we ship?" is asked a few times a day and needs an answer you can stand behind.
Most build waste comes from answering the first question with the machinery
of the second.

- [Incremental and hot reload for the edit loop](#incremental-and-hot-reload-for-the-edit-loop)
- [Full builds only for proof](#full-builds-only-for-proof)
- [Shared build caches](#shared-build-caches)
- [No-op detection](#no-op-detection)
- [Build-lock waits](#build-lock-waits)

## Incremental and hot reload for the edit loop

**Problem.** An agent (or a person) changes one line of UI code, then
rebuilds, reinstalls and relaunches the whole application to look at it.

**Measure it.** Time one edit-to-visible cycle, and count cycles per task.
On an iOS project of ours, a full build per change took about 128 seconds
from edit to screenshot. One task went through 66 build runs in two days, 32
of them red or killed, and each one also queued for the single build machine.

**Fix.** Use the fastest loop the toolchain offers, and set it up once per
working copy:

| Stack | Edit loop | Not the edit loop |
|---|---|---|
| Web front end | dev server with hot module replacement | production build |
| iOS / macOS UI | code injection into a running debug build on the simulator | clean archive build |
| Android | incremental deploy / live edit | release assemble |
| Rust | `cargo check`, incremental debug build | release build |
| JVM | compile daemon, build cache, configuration cache | clean build |
| TypeScript | `tsc --watch`, incremental project builds | full rebuild |
| Containers | layer cache, bind-mounted source | `--no-cache` build |

On the same iOS project, hot reload brought the cycle from about 128 seconds
to about 4.5 seconds per change. That is one measured project on one machine.

Two rules keep the fast loop honest:

1. **When the fast loop breaks, fix the fast loop.** Falling back to full
   rebuilds "for now" silently restores the old cost, and nobody measures it
   again.
2. **The fast loop never produces evidence.** See the next section.

**Minimal example.** The pattern is "up once, reload after each edit, down
when done":

```sh
./dev up                  # once per working copy: start the dev server / injected debug build
# ... edit a file ...
./dev reload              # seconds: push the change into the running process
# ... repeat ...
./dev down
./build --release         # once, at the end: the real build, for proof
```

Time both paths in the ledger so the difference stays visible:

```sh
npx holy-time-is-money time --label ui-reload -- ./dev reload
npx holy-time-is-money time --label ui-full   -- ./build --release
```

## Full builds only for proof

**Problem.** There are two ways to get this wrong. One is running clean, full
builds in the edit loop (the section above). The other is presenting the
output of the fast path as proof: a screenshot from a hot-reloaded debug
build, a test pass from an incremental build with stale objects.

**Measure it.** `audit` flags clean steps (`cargo clean`, `gradle clean`,
`rm -rf node_modules`, `docker build --no-cache`, `xcodebuild clean`) in CI
and scripts. Each is a place to ask: is this run for iterating, or for proof?

**Fix.** Split the two by name, and never let them blur:

> **Hot for iterating, full for evidence.**

| Iteration | Proof |
|---|---|
| incremental, hot, cached | clean enough to be reproducible |
| debug configuration, simulator, dev server | the configuration that ships |
| answers "did my edit work?" | answers "does it pass?" and "is this what we release?" |
| result is never shown as evidence | tests, golden screenshots, anything a person signs off, release artifacts |

If a clean step exists because the incremental build is sometimes wrong, that
is a correctness bug in the build, hidden at the cost of every run. Find the
missing dependency edge and fix it.

**Minimal example.** A build script with the split made explicit:

```sh
case "${1:-dev}" in
  dev)   make build ;;                               # incremental; for the edit loop
  proof) git clean -fdx build/ && make build test ;; # clean; the only output that counts as evidence
esac
```

## Shared build caches

**Problem.** Every working copy, every agent worktree and every CI job
compiles the same unchanged dependencies from scratch.

**Measure it.** Ask the build tool. Most print a summary; `cache-doctor`
reads several of them (Gradle "N actionable tasks: X executed, Y from cache",
Turborepo "Cached: N cached, M total", Nx, Bazel, ccache, sccache):

```sh
./gradlew build | npx holy-time-is-money cache-doctor -
```

A second build with no source change that still "executes" most tasks means
the cache is off, cold every time, or keyed on something volatile.

**Fix.**

- Turn on the tool's own cache: compiler caches (ccache, sccache), task
  caches (Gradle build cache, Turborepo, Nx, Bazel), package caches.
- **Share it** across working copies on one machine (a common cache
  directory) and, where the tool supports it, across machines (a remote
  cache).
- Key on lockfile and toolchain version. The tools do this themselves; your
  job is not to defeat it with timestamps, absolute paths baked into
  outputs, or environment variables that differ per run.
- Give the cache a size cap and a pruning schedule.
- Apply the test from [the cache that never stores](tests.md#the-cache-that-never-stores):
  build twice, the second build must hit.

**Minimal example.**

```sh
npx holy-time-is-money cache-doctor --twice -- ./gradlew assembleDebug
```

Honest note: on our own fleet, Gradle builds took 4.3 hours in a 3-day
window, and whether its build and configuration caches were effective is an
open lead we have not finished measuring. It is listed here as a place to
look, not as a result.

## No-op detection

**Problem.** A build or generation step runs although none of its inputs
changed since it last succeeded, because the script calls it unconditionally.

**Measure it.** Run the step twice in a row and time the second run. If a
no-change run costs more than a second or two, the step has no no-op
detection (or it does not work).

```sh
npx holy-time-is-money time --label codegen --key same -- ./codegen.sh
npx holy-time-is-money time --label codegen --key same -- ./codegen.sh
```

**Fix.** Before doing the work, compare a hash of the inputs with the hash
stored at the last success. Equal: print that nothing changed, exit 0.
This is the pass-reuse idea from [tests](tests.md#per-sha-pass-reuse) applied
to a build step, with one addition: **also check that the outputs still
exist.** A stamp that outlives its outputs is a stale cache.

**Minimal example.**

```sh
stamp=build/.codegen.stamp
now=$(cat schema/*.proto codegen.sh | sha256sum | cut -c1-16)
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$now" ] && [ -d build/generated ]; then
  echo "codegen: inputs unchanged, nothing to do"; exit 0
fi
./run-codegen && echo "$now" > "$stamp"      # the stamp is written only on success
```

`examples/03-pass-reuse/green_cache.sh` is the general form of the same
check.

## Build-lock waits

**Problem.** Two builds in the same working copy, or against the same shared
cache, block each other. The second sits at "waiting for lock" or "another
build is in progress" and looks like a hang. A watcher with a fixed timeout
kills it; a retry starts a third.

**Measure it.** Search logs for the tool's lock message (`Blocking waiting
for file lock`, `Timeout waiting to lock`, `database is locked`, `Another
command is running`) and sum the time between that line and the next line of
real output.

**Fix.**

1. **Do not share what does not need sharing.** One working copy per agent
   (git worktrees). Per-worktree build output directories. The shared part
   should be the content-addressed cache, which is built for concurrency,
   not the output directory, which is not.
2. **Queue explicitly, outside the tool.** If two jobs must not overlap, take
   your own lock first, with a wait you can see and a message that says who
   holds it:

   ```sh
   exec 9> build.lock
   flock --timeout 600 9 || { echo "build.lock held for 10 min by: $(cat build.lock.owner 2>/dev/null)"; exit 75; }
   echo "$$ $(date -u +%H:%M:%S) $USER" > build.lock.owner
   ./build
   ```

3. **A lock wait is not a hang.** A process waiting on a lock uses no CPU and
   prints nothing. An activity-based limit would stop it as idle, correctly:
   it is making no progress. Decide up front which you want. If waiting is
   legitimate, wait for the lock *outside* the limit, then start the limited
   step once you hold it.

**Minimal example.**

```sh
flock build.lock npx holy-time-is-money wait-active --limit 20m -- ./build
```

The wait for the lock is unbounded and visible; the 20-minute soft limit
starts only when the build does.
