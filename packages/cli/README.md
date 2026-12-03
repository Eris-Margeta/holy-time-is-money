# holy-time-is-money

Wall-time saving for everyday AI-agent and CI operation. Find where the time
goes, stop killing work that is still working, find caches that do nothing.

```sh
npx holy-time-is-money audit
```

Node 18+. No runtime dependencies. Linux and macOS. Short name: `htim`.

The method, the chapters and runnable examples are in the repository:
<https://github.com/Eris-Margeta/holy-time-is-money>

We make no promises about what you will save. The tools measure and report;
results depend on your project.

## Commands

### `audit [path]`

Scans a repository for wall-time waste and ranks what it finds.

```sh
npx holy-time-is-money audit
npx holy-time-is-money audit --logs ci-logs/
npx holy-time-is-money audit --one-line          # OK / NOT OK, for agents and scripts
npx holy-time-is-money audit --fail-on high      # exit 1 in CI
```

It reads CI configuration and scripts (GitHub Actions workflows, other CI
YAML, shell scripts, Makefiles, Dockerfiles, `package.json` scripts), logs
given with `--logs`, and the wall-time ledger if there is one.

| Finding | Source | Measured? |
|---|---|---|
| `repeat-on-identical-input`, `red-run-time`, `timeout-kill`, `flaky-evidence` | ledger | yes |
| `cache-does-nothing`, `timeout-kill-in-logs` | logs | counted |
| `fixed-timeout`, `sleep-in-loop`, `long-sleep`, `clean-build`, `blanket-retry` | scripts and CI files | no |
| `gha-no-concurrency`, `gha-no-dependency-cache`, `gha-rust-no-cache`, `gha-fail-fast-off`, `gha-no-path-filter`, `gha-no-timeout` | GitHub Actions workflows | no |

Measured findings are ranked by wall time and come first. The rest are
labelled "not measured": they are places to look. The static rules are text
heuristics; treat a finding as a question, not a verdict.

Options: `--logs <path>` (repeatable), `--ledger <file>`, `--json`,
`--one-line`, `--fail-on any|high|measured`.

### `wait-active --limit <dur> -- <command>`

A time limit that does not kill work that is still working.

```sh
npx holy-time-is-money wait-active --limit 25m -- ./deep-check
npx holy-time-is-money wait-active --limit 10m --watch build.log -- ./build.sh
```

Up to the limit, nothing happens. Past it, the command keeps running while
its process tree uses CPU (or a `--watch` file changes). It is stopped when
idle for `--idle` (default 5 minutes), or at the hard cap (default 4 × the
limit). The whole process tree is stopped: SIGTERM, then SIGKILL after
`--grace`.

| Option | Default | |
|---|---|---|
| `--limit <dur>` | required | soft limit: `900`, `15m`, `1h` |
| `--idle <dur>` | `5m` (never more than the limit) | idle time that ends an extended run |
| `--hard <dur>` / `--hard-mult <n>` | 4 × limit | absolute cap |
| `--watch <file>` | none | file growth counts as activity (repeatable) |
| `--min-cpu <pct>` | `3` | activity threshold, percent of one core |
| `--poll <dur>` | idle/4, 0.2 s to 15 s | sampling interval |
| `--grace <dur>` | `5s` | SIGTERM to SIGKILL |
| `--summary` | off | one final line with rc and wall time |

Exit code: the command's own; `124` when stopped (as `timeout` does); `125`
usage error; `126`/`127` when the command cannot start.

A process that spins at full CPU forever is "active". The hard cap bounds
it; keep the cap. Linux reads `/proc`; macOS uses `ps` (implemented and
parser-tested; we run Linux in production).

### `cache-doctor`

Finds caches that never hit or never store.

```sh
npx holy-time-is-money cache-doctor ci-logs/            # each file is one run
./gradlew build | npx holy-time-is-money cache-doctor - # stdin
npx holy-time-is-money cache-doctor --twice -- ./run-page-tests.sh
```

Verdicts: `NEVER STORES` (misses, no hits, 0 written), `NEVER HITS` (no hits
across two or more runs), `COLD` (one run of misses: not enough to judge),
`OK`.

`--twice` runs the command two times on unchanged input and fails unless
the second run has hits and stores nothing new.

Recognised statistics: any line with `hits=N` and `misses=N` and/or
`stored=N`; GitHub Actions cache messages; Turborepo `Cached: N cached, M
total`; Nx; Gradle `N actionable tasks: …`; Bazel `N processes: … cache
hit`; `ccache -s` (4.x); `sccache --show-stats`.

Exit code: `0` healthy, `1` a cache is sick, `2` no statistics found, `3`
the command given to `--twice` failed.

### `time --label <name> -- <command>`

Runs a command and appends one line to the wall-time ledger
(`.htim/ledger.tsv`): time, label, input key, seconds, exit code.

```sh
npx holy-time-is-money time --label unit-tests -- npm test
npx holy-time-is-money time --quiet --label build -- make all
# OK build rc=0 wall=41s log=.htim/logs/build-2026-12-04T10-02-11-000Z.log
```

The input key defaults to git's tree id on a clean working tree and `dirty`
otherwise; set it with `--key`. `audit` counts runs with the same label and
key after a green run as repeats. `--quiet` writes output to a log file and
prints one line; after a failure, the last `--tail` lines (default 8).

### `wait-file <path>...`

Returns when one of the files changes (created, removed, rewritten), instead
of sleeping. `--timeout` (default 2m, exit `124`), `--poll` (default 1s),
`--exists`.

```sh
npx holy-time-is-money wait-file state.json --timeout 120 && cat state.json
```

### `init [path]`

Installs the agent skill (`.claude/skills/holy-time-is-money/SKILL.md`), a
marked section in `AGENTS.md`, and a `.htim/` line in `.gitignore`. Safe to
run again. `--skill-dir`, `--agents-file`, `--no-agents`, `--print-prompt`.

## License

MIT © 2026 Eris Margeta Kurdali
