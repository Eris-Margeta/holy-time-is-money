# Enforcement

Rules an agent only reads are advice. Within a few hours, or after the first
handover to a fresh session, the advice is gone and the old habits are back:
the suite runs in the foreground, the build blocks the session for nine
minutes, the successor starts from zero and pays for the same waste again.

So the method is enforced by code, at three points an agent cannot skip:

| Point | What runs | Effect |
|---|---|---|
| every tool call | `PreToolUse` / `PostToolUse` hooks | slow foreground steps are blocked with the exact rerun; every step's wall time is recorded; a step far slower than its own history gets feedback |
| every session start | `SessionStart` hook (startup, resume, clear, compact) | the rules, the top 3 measured wastes and the open speedups are in the context of every new session and every successor |
| every handover | `PreToolUse` on agent launches + `verify-handover` | `claude -p`, `codex exec`, `gemini -p` without the handover block are blocked; prompt files can be gated in CI |

And one check that the enforcement itself is on: `doctor`.

## Install

```sh
npx holy-time-is-money init              # skill + AGENTS.md section + hooks
npx holy-time-is-money hooks install     # hooks only
npx holy-time-is-money doctor            # exit 1 when enforcement is off
```

`hooks install` does two things:

1. copies the hook runtime to `.claude/hooks/holy-time-is-money.mjs` (one
   file, Node built-ins only, no `npx` on the hot path). Measured on our
   Linux VM: 71 ms per PreToolUse call and 81 ms per PostToolUse call
   (20 calls each), of which 58 ms is bare Node startup;
2. merges five entries into `.claude/settings.json`:

```json
{
  "hooks": {
    "PreToolUse":         [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/holy-time-is-money.mjs\" pre-tool-use", "timeout": 15 }] }],
    "PostToolUse":        [{ "matcher": "*", "hooks": [{ "...": "post-tool-use" }] }],
    "PostToolUseFailure": [{ "matcher": "*", "hooks": [{ "...": "post-tool-use-failure" }] }],
    "SessionStart":       [{ "matcher": "startup|resume|clear|compact", "hooks": [{ "...": "session-start" }] }],
    "UserPromptSubmit":   [{ "hooks": [{ "...": "user-prompt-submit" }] }]
  }
}
```

Existing hooks and every other setting are kept as they are; our entries are
recognised by the script name and replaced in place, so running it again
changes nothing. A settings file that is not valid JSON is refused and
nothing is written. `hooks uninstall` removes only our entries.

**Commit `.claude/settings.json` and `.claude/hooks/`.** Then every session
in every clone, and every successor a session starts, runs with the hooks on.
That is the point: enforcement that lives in one person's home directory
ends at the first handover to another machine.

Scopes:

| Flag | File | Use |
|---|---|---|
| (none) | `.claude/settings.json` | the project, every clone; recommended |
| `--local` | `.claude/settings.local.json` | only you, this checkout |
| `--user` | `~/.claude/settings.json` (script in `~/.claude/hooks/`) | every project on this machine |

## What the hooks do

### PreToolUse: block slow foreground steps

A shell step is **slow** when

- its label has a measured median of at least `slowSeconds` (default 60 s)
  in `.htim/steps.tsv`, or
- it is on the default list (builds, test suites, clones, `git worktree add`,
  deploys: `npm test`, `cargo build`, `./gradlew`, `xcodebuild`,
  `docker build`, `git clone`, `kubectl apply`, `wrangler deploy`, ...), and
  there are not yet three measured runs of it under `slowSeconds`.

Measured history wins in both directions: a script nobody listed that took
four minutes is blocked next time; an `npm test` that measures 3 s three
times is allowed in the foreground.

A slow step is allowed when it does not hold the session:

- `run_in_background: true` (Claude Code), `is_background` (Gemini);
- a trailing `&`, `nohup`, `setsid`, `systemd-run`, `tmux new -d`;
- under `holy-time-is-money wait-active`.

Otherwise the hook exits 2 and the agent reads:

```
holy-time-is-money: blocked a slow step in the foreground: "npm test" (on the default slow list (test suite); no fast measured runs yet).
A foreground run holds this whole session until the step ends, and a fixed timeout around it kills work that is still going. Rerun it one of these ways:
  1. the same command with run_in_background: true (Claude Code Bash) or is_background (Gemini), then read its result file when it ends;
  2. npx holy-time-is-money wait-active --limit 30m --summary -- sh -c 'cd app && npm test'
     (keeps going while it works, stops it when idle or at the hard cap, one result line).
Three measured runs under 1m 00s (for example under wait-active) and this label is allowed in the foreground again. Project exceptions: "allow" in .htim.json.
```

The **label** of a command is its main simple command: `cd app && npm test --
--watch=false` is `npm test`; `FOO=1 npx jest src/a.test.ts` is `jest`;
`wait-active ... -- sh -c 'cargo test'` is `cargo test`. Runs under
`wait-active` count toward the label's history.

### PreToolUse: the handover gate

A shell command that launches another agent session (`claude -p`,
`claude --print`, `codex exec`, `gemini -p`) is blocked unless its prompt
carries the handover block: inline, from `$(npx holy-time-is-money handover)`,
or in a file the command reads (`"$(cat brief.md)"`, `< brief.md`, an
argument). Set `handoverAgentTool: true` to require it in Claude Code
subagent (`Agent`/`Task`) prompts too; it is off by default because most
subagents are short helpers, not successors.

### PostToolUse: record, and say when a step is out of line

Every tool call becomes one line in `.htim/steps.tsv`:

```
# time	session	tool	label	seconds	mode	status
2026-12-04T08:01:12.410Z	3f9c…	Bash	npm test	241.30	wrapped	ok
2026-12-04T08:05:40.002Z	3f9c…	Read	Read	0.02	tool	ok
2026-12-04T08:06:03.117Z	3f9c…	Bash	cargo build	0.00	fg	blocked
```

The time comes from the agent (`duration_ms`) where it sends one, otherwise
from the start time the PreToolUse hook wrote. `mode` is `fg`, `bg`,
`wrapped` (under `wait-active`), `tool` (not a shell command) or `meta`;
`status` is `ok`, `fail` (PostToolUseFailure), `blocked`, or the session
source for session starts.

Feedback goes back to the agent when

- a step took more than `factor` (3) times its rolling median over at least
  three earlier runs, and at least `minFeedbackSeconds` (10 s): "took 50s,
  4.6x its median 11s over 4 runs. Before running it again, find what
  changed: a cache that missed, a full rebuild where an incremental one
  would do, a whole suite where one test would do, a lock or queue wait";
- a foreground shell step held the session for `foregroundSeconds` (120 s).
  From then on the step is measured slow and PreToolUse blocks it in the
  foreground.

Each feedback also opens a speedup in `.htim/speedups.tsv`, so the next
session and the next handover see it.

### SessionStart and UserPromptSubmit: every session starts with the discipline

On startup, resume, clear and compact, the agent gets the rules, the top
three wastes measured in *earlier* sessions (by total wall time, last 14
days), and the open speedups. A compaction is a handover to yourself; it
gets the same block. Each prompt gets one short reminder line.

## Handover

```sh
npx holy-time-is-money handover >> brief.md     # rules + measured wastes + open speedups
npx holy-time-is-money verify-handover brief.md # exit 1 and name what is missing
claude -p "$(cat brief.md)"                     # allowed by the gate
```

The block sits between `<!-- htim:handover:start -->` and
`<!-- htim:handover:end -->` and has three sections: `### Rules`,
`### Measured top wastes`, `### Open speedups`. `verify-handover` reads a
file or `-` (stdin); use it in a launcher script or as a CI check on a
directory of prompt files.

Open speedups:

```sh
npx holy-time-is-money speedup add "ios build 9m -> incremental + hot reload"
npx holy-time-is-money speedup done 3 --note "128s -> 4.5s per edit, 10 runs"
npx holy-time-is-money speedup list
```

## doctor: is enforcement actually on?

```
$ npx holy-time-is-money doctor
ok    hooks configured in /repo/.claude/settings.json
ok    PreToolUse hook
ok    PostToolUse hook
ok    PostToolUseFailure hook
ok    SessionStart hook
ok    UserPromptSubmit hook
ok    hook script 0.2.0
ok    hook script blocks a slow foreground step (smoke test)
ok    /repo/.htim/steps.tsv: last write 3m 10s ago, 412 steps
doctor: ok
```

It exits 1 when any of these is true: no hooks in the project, local or user
settings; a required event without our hook; a SessionStart matcher that
skips startup, resume or compact; the hook script missing or not blocking a
slow step (doctor runs it as a smoke test); `disableAllHooks` set in any
scope; `.htim.json` broken; no write to `.htim/steps.tsv` within
`--max-age` (default 24 h). The last one is the real test: hooks that are
configured but never fire leave no lines.

In CI, where no agent session runs, check the configuration only:

```yaml
- run: npx holy-time-is-money doctor --no-activity
```

Hook errors never break the agent: the hook exits 0 and writes the error to
`.htim/hook-errors.log`, which doctor reports.

## Tuning: `.htim.json`

Committed in the project root. Every key is optional.

```json
{
  "slowSeconds": 60,
  "factor": 3,
  "minFeedbackSeconds": 10,
  "foregroundSeconds": 120,
  "slow": ["^\\./scripts/e2e\\.sh"],
  "allow": ["^make lint\\b"],
  "backgroundWrappers": ["scripts/bg"],
  "handoverGate": true,
  "handoverAgentTool": false,
  "block": true
}
```

`backgroundWrappers` (default `[]`): commands that start their payload
detached and return at once (a project's own `bg` launcher). A command whose
command word is one of them (exact value or path suffix, `./` ignored) counts
as background, so `scripts/bg id -- git clone ...` is allowed. A slow step
chained next to the wrapper (`bg x -- true && git clone ...`) is still blocked.

`block: false` keeps the timing and the feedback and stops blocking; doctor
warns about it. Use it for a measuring week before turning blocks on, not as
a permanent state.

## Other agents

| Agent | Mechanism | Install |
|---|---|---|
| Claude Code | hooks in `.claude/settings.json` | `hooks install` (tested end to end) |
| Gemini CLI | hooks in `.gemini/settings.json` (`BeforeTool`, `AfterTool`, `SessionStart`, `BeforeAgent`) | `hooks install --agent gemini` (same runtime and stdin JSON shape; the event mapping is unit-tested, a live Gemini session is not) |
| anything with command hooks on stdin JSON | wire it by hand | `holy-time-is-money hook <event>`: exit 2 + stderr = blocked |
| no hook mechanism (Codex CLI and others, at the time of writing) | a wrapper | `holy-time-is-money guard -- <cmd>`: the same policy, exit 2 when blocked; put it in the agent's shell wrapper or allowlist only `guard`-prefixed commands; plus `doctor --no-activity` in CI and the `AGENTS.md` section |

Hook interfaces change between agent versions. If yours has a hook mechanism
that is not listed, the runtime only needs: the event name, the tool name,
the shell command, and a way to say "blocked, here is why".

## Limits

- A determined agent can edit `.claude/settings.json` or `.htim.json`. The
  hooks enforce a habit, not a security boundary; `doctor` in CI catches a
  removed hook, a review catches an `allow` pattern that is too wide.
- The label is a heuristic over the command text. Two very different
  commands with the same program and subcommand share a history.
- The default list errs on the side of blocking. The first three measured
  runs of a fast `npm test` go through `wait-active` or the background.
