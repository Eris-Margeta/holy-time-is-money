# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Guide and rule: keep slow UI tests out of the edit loop (docs/tests.md, skill/AGENTS-section.md).

## [0.3.0] - 2026-12-18

### Changed

- Pragmatic hooks: less text per session, one ledger entry per slow label.
  - Auto speedups: one entry per label with a counter and the cost of the day
    (`[auto] <label>: Nx slow, cost=<s>s ...`), created only once the label costs 30 minutes
    a day. Manual entries are unchanged.
  - `speedup list` shows manual entries first, then the top auto entries by cost, 10 in all
    (`--all` shows every row). The handover block lists the top 10 and counts manual entries only.
  - `speedup close --auto` closes every open auto entry (a status change, rows stay);
    `speedup reopen --auto` undoes it.
  - SessionStart injects 5 lines. UserPromptSubmit prints its line once per session id.
    PostToolUse feedback only for steps of 120 s or more (`minFeedbackSeconds` now defaults to 120).

### Added

- `htim bundle`: bundled CI, one full run per bundle of landed changes instead of one per
  change. A TSV ledger (`# card, merge_sha, tree, smoke, time`) and `.green` / `.red`
  markers next to it (`<sha> <tree> [<jobs>]`).
  - `bundle add` records a landed change and its smoke result (`green|red|skip`).
  - `bundle status`: green marker, changes since the green full run, red marker, avoided runs.
  - `bundle run -- <cmd>`: runs the full command once per tree; a tree that is already
    green prints `BUNDLE-SKIP same tree` and appends an `avoided` row. Exit 0 writes
    `.green` and removes `.red`; any other exit writes `.red`.
  - `bundle bisect --good <sha> -- <cmd>`: binary search over the first-parent merges,
    each in a temporary worktree; prints `BUNDLE-CULPRIT <sha> <card>` or
    `BUNDLE-NOCULPRIT` (exit 3).
- `htim idle`: idle resources are waste. Every resource is used unless it is not needed;
  not needed requires a reason. Resources are declared in `.htim/resources.tsv` (name,
  kind, probe, optional cost_per_hour, optional grace_min); a probe prints `busy` or
  `idle`, anything else is `unknown` (counted, never busy).
  - `idle check [--strict] [--grace <min>] [--timeout <dur>]`: runs the probes in parallel
    with a bounded timeout each, appends `.htim/idle.tsv`; `--strict` exits 1 and prints
    `IDLE-NO-REASON <resource> <minutes> -> ...` for idle past grace without a reason.
  - `idle reason <resource> "<why>" [--until <dur>]` (default 2h, max 7d, at least 10
    characters), `idle reasons` (expired ones marked), `idle report [--since <dur>]`
    (busy %, idle hours explained/unexplained, cost of unexplained idle).
- `htim handover`: an "Idle resources" section (the rule line and unexplained idle per
  resource since the last handover). The SessionStart rules carry the same rule line.

## [0.2.2] - 2026-12-04

Runs on npm and on Bun: one package, `npx holy-time-is-money` and `bunx holy-time-is-money`.

### Added

- `engines.bun` (`>=1.1`) next to `engines.node` (`>=18`).
- `npm run test:bun`: the CLI test suite under `bun test` (87/87 on Bun 1.4.5).
- `npm run smoke` (`scripts/smoke-pack.mjs`): `npm pack` and `bun pm pack` must ship the
  same files; the tarball is installed with npm and with bun and run via `npx`, `bunx`
  and `bunx --bun` (`--version`, `--help`, `init`, `doctor`, and a bad subcommand that
  must exit non-zero).
- CI: a Bun job (suite + tarball smoke) next to the Node 18/20/22 matrix.
- README: install via npm and via bun, side by side.

### Fixed

- The committed `.claude/hooks/holy-time-is-money.mjs` in this repository was still the
  0.2.0 runtime; regenerated (CI checks it with `git diff --exit-code`).

## [0.2.1] - 2026-12-04

- hooks: `backgroundWrappers` in `.htim.json`: project launchers that start their payload detached count as background, so the PreToolUse gate no longer blocks them (a bare foreground slow step is still blocked).

## [0.2.0] - 2026-12-04

Enforcement: the rules are applied by hooks in every session and every
handover, not only written down.

### Added

- **`hooks install|uninstall|status`**: copies a self-contained hook runtime
  to `.claude/hooks/holy-time-is-money.mjs` and merges PreToolUse,
  PostToolUse, PostToolUseFailure, SessionStart (startup, resume, clear,
  compact) and UserPromptSubmit hooks into `.claude/settings.json`. Existing
  hooks and settings are kept; idempotent; invalid JSON is refused.
  `--local`, `--user`, `--agent gemini` (`.gemini/settings.json`).
  - PreToolUse blocks a slow shell step in the foreground (measured median in
    `.htim/steps.tsv`, or the default list: builds, test suites, clones,
    `git worktree add`, deploys) unless it runs in background or under
    `wait-active`, and prints the exact rerun. Measured history overrides
    the list both ways.
  - PreToolUse blocks `claude -p`, `codex exec`, `gemini -p` whose prompt
    (inline or in a file the command reads) lacks the handover block;
    optional for subagent prompts (`handoverAgentTool`).
  - PostToolUse records every tool call in `.htim/steps.tsv` and gives
    feedback when a step takes > 3x its rolling median or holds the session
    in the foreground > 2 min; each feedback opens a speedup.
  - SessionStart injects the rules, the top 3 wastes of earlier sessions and
    the open speedups; UserPromptSubmit adds one line.
  - Hook errors never break the agent: exit 0, logged to
    `.htim/hook-errors.log`.
- **`doctor`**: exit 1 when enforcement is off (hooks missing or disabled,
  hook script missing or not blocking in a smoke test, no recent write to
  `steps.tsv`); `--no-activity` for CI.
- **`handover`** and **`verify-handover <file|->`**: the block every
  handover prompt carries (rules, measured top wastes, open speedups) and
  the gate that checks it.
- **`speedup add|done|list`**: open speedups, carried into sessions and
  handovers.
- **`guard -- <cmd>`**: the hook policy as a wrapper for agents without
  hooks; **`hook <event>`** for wiring other agents by hand.
- `.htim.json` for tuning (`slowSeconds`, `factor`, `foregroundSeconds`,
  `slow`, `allow`, `handoverGate`, `handoverAgentTool`, `block`).
- Chapter [docs/enforcement.md](docs/enforcement.md).

### Changed

- `init` installs the hooks by default (`--no-hooks` to skip).
- The skill, the `AGENTS.md` section and the prompt describe the enforced
  rules and the handover block.

### Known limits

- Gemini CLI: the hook config and event mapping are unit-tested; a live
  Gemini session is not. Codex CLI and other agents without a hook
  mechanism get `guard` and `doctor --no-activity` in CI.
- The hooks enforce a habit, not a security boundary: an agent that edits
  its own settings can remove them; `doctor` in CI catches that.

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
