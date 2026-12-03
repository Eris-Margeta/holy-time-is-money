#!/usr/bin/env bash
# Run every example's check and print one line per example.
#   ./run-all.sh          one line each (the full output goes to a log file)
#   ./run-all.sh -v       show each check's output
set -u
cd "$(dirname "$0")"
verbose=0; [ "${1:-}" = "-v" ] && verbose=1
logdir=$(mktemp -d)
fail=0; total=0; t_all=$(date +%s)
for check in [0-9]*/check.sh; do
  name=$(dirname "$check"); total=$((total + 1))
  t0=$(date +%s)
  if [ $verbose -eq 1 ]; then echo "== $name"; bash "$check" 2>&1 | tee "$logdir/$name.log"; rc=${PIPESTATUS[0]}
  else bash "$check" > "$logdir/$name.log" 2>&1; rc=$?; fi
  wall=$(( $(date +%s) - t0 ))
  if [ $rc -ne 0 ]; then
    fail=$((fail + 1))
    echo "NOT OK $name rc=$rc wall=${wall}s log=$logdir/$name.log"
    grep '^FAIL' "$logdir/$name.log" | head -n 5 | sed 's/^/  /'
  elif grep -q '^SKIP' "$logdir/$name.log"; then
    echo "SKIP   $name ($(grep -m1 '^SKIP' "$logdir/$name.log" | sed 's/^SKIP [^ ]* //'))"
  else
    echo "OK     $name checks=$(grep -c '^PASS' "$logdir/$name.log") wall=${wall}s"
  fi
done
echo "$((total - fail))/$total examples OK in $(( $(date +%s) - t_all ))s"
[ $fail -eq 0 ] && rm -rf "$logdir"
exit $((fail > 0))
