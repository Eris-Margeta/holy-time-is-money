# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-04

First release.

### Added

- **Knowledge base.** Six chapters, each practice as problem, measurement,
  fix and minimal example: measure first; tests; builds; tools, runners and
  queues; watching long runs; agent operation. Plus the rules on one page,
  field notes with what was and was not measured, and a glossary.
- **CLI `holy-time-is-money`** (short name `htim`), Node 18+, no runtime
  dependencies:
  - `audit`: scans CI configuration, scripts, logs and the wall-time ledger;
    ranked report with measured and unmeasured findings kept apart;
    `--json`, `--one-line`, `--fail-on`.
  - `wait-active`: activity-based time limit with idle window and hard cap;
    Linux (`/proc`) and macOS (`ps`).
  - `cache-doctor`: finds caches that never hit or never store, from logs or
    by running a command twice (`--twice`).
  - `time`: wall-time ledger; `--quiet` for one-line results.
  - `wait-file`: wait for a state file to change.
  - `init`: installs the agent skill and an `AGENTS.md` section.
- **Agent skill**: `SKILL.md`, an `AGENTS.md` section and a generic prompt.
- **Nine runnable examples**, each with a self-check, and `run-all.sh`.

### Known limits

- The macOS path of `wait-active` is implemented and its parser is tested;
  it has not been measured in production use.
- `audit` workflow rules are text heuristics for GitHub Actions; other CI
  systems get the line-based rules only.
- Windows is not supported.
