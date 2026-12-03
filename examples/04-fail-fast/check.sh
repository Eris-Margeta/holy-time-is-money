#!/usr/bin/env bash
# One shard fails after 1 s; three siblings would run 6 s. Takes about 8 seconds.
set -u
cd "$(dirname "$0")"
if ! command -v setsid > /dev/null; then echo "SKIP 04-fail-fast (needs setsid)"; exit 0; fi
if [ "${BASH_VERSINFO[0]}" -lt 5 ] || { [ "${BASH_VERSINFO[0]}" -eq 5 ] && [ "${BASH_VERSINFO[1]}" -lt 1 ]; }; then
  echo "SKIP 04-fail-fast (needs bash 5.1+ for wait -n -p)"; exit 0
fi
fail=0
shards=("sleep 6" "sleep 1; exit 3" "sleep 6" "sleep 6")
secs() { awk -v a="$1" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }'; }
between() { awk -v x="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(x >= lo && x <= hi) }'; }

t=$(date +%s.%N); ./failfast.sh "${shards[@]}" > /dev/null; rc=$?; fast=$(secs "$t")
if [ $rc -eq 3 ] && between "$fast" 0.9 3; then echo "PASS fail-fast: red reported after ${fast}s (rc=$rc)"; else echo "FAIL fail-fast: rc=$rc after ${fast}s"; fail=1; fi

t=$(date +%s.%N); ./failfast.sh --no-fail-fast "${shards[@]}" > /dev/null; rc=$?; slow=$(secs "$t")
if [ $rc -eq 3 ] && between "$slow" 5.9 9; then echo "PASS without it: the same red after ${slow}s (rc=$rc)"; else echo "FAIL no-fail-fast: rc=$rc after ${slow}s"; fail=1; fi

t=$(date +%s.%N); ./failfast.sh "sleep 1" "sleep 1" > /dev/null; rc=$?
if [ $rc -eq 0 ]; then echo "PASS all green: rc=0, nothing stopped"; else echo "FAIL green run rc=$rc"; fail=1; fi
exit $fail
