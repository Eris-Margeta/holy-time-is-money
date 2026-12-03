# Security

## Reporting

Please report security problems privately to **eris.margeta@gmail.com**, or
through GitHub's "Report a vulnerability" on this repository. Do not open a
public issue for them. You will get an answer as soon as we can give one; we
do not promise a response time.

## What the CLI does on your machine

So you can judge the exposure yourself:

- **`audit`, `cache-doctor <logs>`** read files under the paths you give
  them and print a report. They execute nothing and send nothing anywhere.
- **`wait-active`, `time`, `cache-doctor --twice`** run the command you put
  after `--`, with your privileges, exactly as given. `wait-active` reads
  process information (`/proc` on Linux, `ps` elsewhere) and sends signals
  only to the process tree of the command it started.
- **`time`** appends to `.htim/ledger.tsv`; with `--quiet` it writes the
  command's output to `.htim/logs/`. Those logs contain whatever your
  command prints, secrets included. `init` adds `.htim/` to `.gitignore`;
  if you did not run `init`, add it yourself.
- **`init`** writes `SKILL.md`, a marked section in `AGENTS.md`, and a line
  in `.gitignore`, in the directory you name.
- **No network access**, no telemetry, no runtime dependencies.

## The examples

The example scripts are meant to be read before they are run. They create
temporary directories, start short-lived processes, and stop only process
groups they created themselves.

## Supported versions

The latest released version.
