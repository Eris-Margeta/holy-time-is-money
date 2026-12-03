## Wall time (holy-time-is-money)

Waiting and redoing are the expensive parts of this work. Rules for every agent in this repository:

- **Before rerunning anything long, say what changed since its last result.** Nothing changed: reuse the result.
- **One failing test first**, with the single-test filter, until green. Then the full suite, once.
- **Fast loop for iterating, real build for evidence.** Hot reload and incremental builds are for the edit loop. Proof, screenshots for people, and releases come from a full run.
- **No fixed timeouts around long steps.** Use `npx holy-time-is-money wait-active --limit <dur> -- <cmd>`: it extends while the step is working and stops it when idle or at the hard cap.
- **No blind sleeps.** `npx holy-time-is-money wait-file <state file> --timeout <dur>` returns when the state changes.
- **Logs go to files, not into context.** `npx holy-time-is-money time --quiet --label <name> -- <cmd>` prints one `OK`/`NOT OK` line and records the wall time in `.htim/ledger.tsv`.
- **Every cache prints `hits= misses= stored=`** and has a run-twice test (`npx holy-time-is-money cache-doctor --twice -- <cmd>`).
- **"Still running" is not a failure.** Keep waiting while the job is active and report its real result.
- **Report slow loops** you notice as `SPEEDUP: <where> <cost now> -> <fix>`, with before/after wall time from real runs once fixed. No measurement, no claimed saving.

Find the largest item first: `npx holy-time-is-money audit`.
