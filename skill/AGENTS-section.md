## Wall time (holy-time-is-money)

Waiting and redoing are the expensive parts of this work. Rules for every agent in this repository:

- **Before rerunning anything long, say what changed since its last result.** Nothing changed: reuse the result.
- **One failing test first**, with the single-test filter, until green. Then the full suite, once.
- **Fast loop for iterating, real build for evidence.** Hot reload and incremental builds are for the edit loop. Proof, screenshots for people, and releases come from a full run.
- **No UI or device tests in the edit loop.** Look at the running app after each edit; run the affected UI tests once per batch and the full suite once before a release. Keep one warm workspace per session.
- **No fixed timeouts around long steps.** Use `npx holy-time-is-money wait-active --limit <dur> -- <cmd>`: it extends while the step is working and stops it when idle or at the hard cap.
- **No blind sleeps.** `npx holy-time-is-money wait-file <state file> --timeout <dur>` returns when the state changes.
- **Logs go to files, not into context.** `npx holy-time-is-money time --quiet --label <name> -- <cmd>` prints one `OK`/`NOT OK` line and records the wall time in `.htim/ledger.tsv`.
- **Every cache prints `hits= misses= stored=`** and has a run-twice test (`npx holy-time-is-money cache-doctor --twice -- <cmd>`).
- **"Still running" is not a failure.** Keep waiting while the job is active and report its real result.
- **Report slow loops** you notice as `SPEEDUP: <where> <cost now> -> <fix>`, with before/after wall time from real runs once fixed. No measurement, no claimed saving.

- **Slow steps never run in the foreground** (builds, test suites, clones, `git worktree add`, deploys, anything `.htim/steps.tsv` measured slow): `run_in_background`, or under `wait-active`. The hooks in `.claude/settings.json` block them otherwise and print the rerun command.
- **Every handover prompt carries the wall-time block**: `npx holy-time-is-money handover >> <prompt file>`; check with `npx holy-time-is-money verify-handover <file>`. Agent launches without it are blocked.
- **Do not disable or edit the hooks** to get a step through. If a step is wrongly blocked, run it under `wait-active` (three fast measured runs unblock it) or ask for an `allow` entry in `.htim.json`.

Find the largest item first: `npx holy-time-is-money audit`. Check enforcement: `npx holy-time-is-money doctor`.
