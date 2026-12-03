#!/usr/bin/env bash
# A job finishes after 1 s. A loop that sleeps 5 s notices after 5. Takes about 9 seconds.
set -u
cd "$(dirname "$0")"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fail=0
secs() { awk -v a="$1" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }'; }
between() { awk -v x="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(x >= lo && x <= hi) }'; }

echo queued > "$work/state"
( sleep 1; echo done > "$work/state.tmp"; mv "$work/state.tmp" "$work/state" ) &
t=$(date +%s.%N); sleep 5; blind=$(secs "$t")      # the old loop body: sleep, then look
echo "     blind sleep 5:          noticed after ${blind}s"

echo queued > "$work/state"
( sleep 1; echo done > "$work/state.tmp"; mv "$work/state.tmp" "$work/state" ) &
t=$(date +%s.%N); ./wait_for_change.sh "$work/state" 5 0.2; rc=$?; event=$(secs "$t")
if [ $rc -eq 0 ] && between "$event" 0.8 3; then echo "PASS event wait (max 5): noticed after ${event}s"; else echo "FAIL event wait rc=$rc ${event}s"; fail=1; fi

t=$(date +%s.%N); ./wait_for_change.sh "$work/state" 2 0.2; rc=$?; none=$(secs "$t")
if [ $rc -eq 124 ] && between "$none" 0.9 4; then echo "PASS no change: gives up at the maximum (rc=124, ${none}s)"; else echo "FAIL timeout rc=$rc ${none}s"; fail=1; fi
wait
exit $fail
