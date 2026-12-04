You are going to reduce the wall time people and agents spend waiting in this
repository. Work in this order and do not skip the measurement.

1. Measure. Run `npx holy-time-is-money audit` in the repository root. If CI
   logs are available locally, add `--logs <dir>`. Read the ranked report.
   If there is no wall-time ledger yet, wrap the two or three slowest
   everyday commands (tests, build, the main check) with
   `npx holy-time-is-money time --label <name> -- <command>` and run each
   once so there is a baseline.

2. Tell me, in a short list, the three largest items: what it is, where it
   is (file and line), its measured cost or "not measured", and the fix you
   propose. If the report shows nothing worth doing, or the whole loop is
   already fast, say that this is not a good fit and stop.

3. After I pick one, apply the smallest change that removes it. Typical fixes:
   - a fixed `timeout N cmd` becomes
     `npx holy-time-is-money wait-active --limit N -- cmd`;
   - a `sleep N` in a polling loop becomes
     `npx holy-time-is-money wait-file <state file> --timeout N`;
   - a cache with 0 hits or 0 stores gets its key or write path fixed and a
     run-twice test (`npx holy-time-is-money cache-doctor --twice -- cmd`);
   - a suite that reruns on identical input gets a pass marker keyed on a
     content hash of its inputs and tool versions, bypassed for release runs;
   - a full rebuild in the edit loop becomes incremental or hot reload, with
     full builds kept for proof and release.

4. Prove it with the same measurement, before and after, from real runs.
   Report as `SPEEDUP: <where> <before> -> <after> (how measured)`. If you
   could not measure the after value, write "after: not measured". Never
   estimate a saving.

5. Add the guard that fails if the saving disappears (for a cache: the
   run-twice test and a hits/misses/stored line on every run).

6. Turn the rules into enforcement: `npx holy-time-is-money init` (or `hooks
   install` for hooks only), then `npx holy-time-is-money doctor
   --no-activity`, and commit `.claude/settings.json` and `.claude/hooks/`.
   From then on slow foreground steps are blocked, every step is timed, and
   every handover prompt must carry `npx holy-time-is-money handover`.

Rules while you work: reproduce one failing test before any full run; send
long output to a file and read only the exit code and last lines; never
present the output of a fast path as evidence; never cache a red result;
keep a hard cap on every soft limit; kill only processes you started.
