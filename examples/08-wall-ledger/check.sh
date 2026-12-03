#!/usr/bin/env bash
# Record a few real runs, then rank the waste. Takes about 6 seconds.
set -u
cd "$(dirname "$0")"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
export LEDGER="$work/ledger.tsv"
fail=0

./timed.sh ci-full   tree:aaa -- sleep 1.0              # green
./timed.sh ci-full   tree:aaa -- sleep 1.0              # the same input again: a repeat
./timed.sh ci-full   tree:aaa -- sleep 1.0              # and again
./timed.sh ci-full   tree:bbb -- sleep 1.0              # new input: real work
./timed.sh e2e       tree:bbb -- sh -c 'sleep 0.6; exit 1'      # red
./timed.sh deep-check tree:bbb -- sh -c 'sleep 0.4; exit 124'   # killed by a time limit
./timed.sh lint      dirty    -- sleep 0.1              # a dirty tree is never a repeat
./timed.sh lint      dirty    -- sleep 0.1

out=$(./waste_report.sh "$LEDGER")
echo "$out" | sed 's/^/     /'
top=$(echo "$out" | sed -n 2p)
case "$top" in *"repeat  ci-full"*"2 run(s)"*) echo "PASS the largest item is the repeat on identical input (2 runs, about 2 s)" ;; *) echo "FAIL top line: $top"; fail=1 ;; esac
echo "$out" | grep -q "red     e2e" && echo "$out" | grep -q "killed  deep-check" && echo "PASS red and killed runs are listed with their seconds" || { echo "FAIL missing red/killed"; fail=1; }
echo "$out" | grep -q "lint" && { echo "FAIL a dirty-tree run was counted as a repeat"; fail=1; } || echo "PASS runs on a dirty tree are never counted as repeats"
[ "$(wc -l < "$LEDGER" | tr -d ' ')" -eq 8 ] && echo "PASS one ledger line per run (8)" || { echo "FAIL ledger line count"; fail=1; }
exit $fail
