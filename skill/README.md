# The agent skill

Three files, one method, for three ways of telling a coding agent about it.

| File | Use it when |
|---|---|
| [`SKILL.md`](SKILL.md) | your agent supports skills (a directory with a `SKILL.md` it loads on demand) |
| [`AGENTS-section.md`](AGENTS-section.md) | your agent reads `AGENTS.md` or a similar always-loaded instruction file |
| [`PROMPT.md`](PROMPT.md) | anything else: paste it at the start of a session |

## Install

```sh
npx holy-time-is-money init
```

This writes `SKILL.md` to `.claude/skills/holy-time-is-money/`, adds the
section to `AGENTS.md` between two markers (created if missing, updated in
place if present), installs the enforcement hooks into
`.claude/settings.json` (existing hooks kept; see
[docs/enforcement.md](../docs/enforcement.md)), and puts `.htim/` in
`.gitignore`. Running it again changes nothing. `--no-hooks` skips the
hooks; without them the rules are advice only.

Other locations:

```sh
npx holy-time-is-money init --skill-dir .agents/skills/holy-time-is-money
npx holy-time-is-money init --agents-file CLAUDE.md
npx holy-time-is-money init --no-agents
npx holy-time-is-money init --print-prompt     # prints PROMPT.md
```

Or copy the files by hand. They have no dependencies on the CLI beyond the
commands they mention, and every rule in them can be followed without it.

## What the skill teaches

1. Measure first. No fix without a baseline, no claimed saving without an
   after number.
2. The patterns that cost wall time, each with its symptom and its fix.
3. Rules for the agent's own behaviour: what changed since the last result,
   one failing test first, logs to files, no blind sleeps, no early give-up.
4. What is never traded for speed: a correct verdict, real evidence, other
   people's processes.

It also tells the agent when the method is **not a good fit**, so it stops
instead of optimising something nobody waits for.

## Keeping the copies in sync

`skill/` is the source of truth. The CLI package carries copies in
`packages/cli/templates/`, written by `npm run sync` (part of `npm run build`).
CI fails if they differ.
