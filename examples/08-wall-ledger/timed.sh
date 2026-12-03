#!/usr/bin/env bash
# Record the wall time of a command: one line per run in a ledger.
#
#   timed.sh <label> <input key> -- <command...>
#
#   <ISO time> TAB <label> TAB <input key> TAB <seconds> TAB <exit code>
#
# The input key says what the run was given (a git tree id, a content hash).
# Two runs with the same label and key did the same work. This is the same
# format `npx holy-time-is-money time` writes and `audit` reads.
set -u
label=$1; key=$2; shift 3
ledger=${LEDGER:-.htim/ledger.tsv}
mkdir -p "$(dirname "$ledger")"
t0=$(date +%s.%N)
"$@"; rc=$?
secs=$(awk -v a="$t0" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }')
printf '%s\t%s\t%s\t%s\t%d\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$label" "$key" "$secs" "$rc" >> "$ledger"
exit $rc
