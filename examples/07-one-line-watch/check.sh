#!/usr/bin/env bash
# Two detached jobs write 5000 log lines each. The watcher reads two lines. Takes about 4 seconds.
set -u
cd "$(dirname "$0")"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fail=0
inbox="$work/inbox"

./run_detached.sh build "$inbox" "$work/build.log" -- bash -c 'for i in $(seq 5000); do echo "compiling unit $i"; done; sleep 1; echo "build finished: 5000 units"' > /dev/null
./run_detached.sh e2e   "$inbox" "$work/e2e.log"   -- bash -c 'for i in $(seq 5000); do echo "step $i ok"; done; sleep 2; echo "assertion failed: cart total"; exit 1' > /dev/null

got=""
for _ in 1 2; do
  out=$(./wait_inbox.sh "$inbox" 20) || { echo "FAIL no result line within 20 s"; fail=1; break; }
  got+="$out"$'\n'
done
printf '%s' "$got" | sed 's/^/     /'

lines=$(printf '%s' "$got" | grep -c .)
bytes=$(printf '%s' "$got" | wc -c | tr -d ' ')
logbytes=$(cat "$work/build.log" "$work/e2e.log" | wc -c | tr -d ' ')
if [ "$lines" -eq 2 ] && [ "$bytes" -lt 400 ]; then echo "PASS watched two jobs by reading $bytes bytes; their logs hold $logbytes bytes"; else echo "FAIL read $lines lines, $bytes bytes"; fail=1; fi
if printf '%s' "$got" | grep -q "build DID rc=0" && printf '%s' "$got" | grep -q "e2e DIDNT rc=1 .*assertion failed: cart total"; then
  echo "PASS each line carries the verdict, the exit code and the last line of output"
else echo "FAIL result lines are wrong"; fail=1; fi
./wait_inbox.sh "$inbox" 1; rc=$?
if [ $rc -eq 124 ]; then echo "PASS nothing new: the watcher prints nothing (rc=124)"; else echo "FAIL expected 124, got $rc"; fail=1; fi
exit $fail
