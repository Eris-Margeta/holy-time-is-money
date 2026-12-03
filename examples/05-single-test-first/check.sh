#!/usr/bin/env bash
# Compares the two ways of checking a fix. Takes about 8 seconds.
set -u
cd "$(dirname "$0")"
fail=0
single="python3 -m unittest -q test_pricing.TestPricing.test_discount_is_a_percentage 2>/dev/null"
full="python3 -m unittest -q test_pricing 2>/dev/null"
secs() { awk -v a="$1" -v b="$(date +%s.%N)" 'BEGIN { printf "%.1f", b - a }'; }
less() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a < b) }'; }

# The wasteful way: rerun everything to see whether one test is fixed.
t=$(date +%s.%N); bash -c "$full"; rc=$?; whole=$(secs "$t")
[ $rc -ne 0 ] && echo "     full suite, still red:        ${whole}s to learn that one test fails"

# The loop: the single test, while it is red.
t=$(date +%s.%N); ./one_test_first.sh "$single" "$full" > /dev/null; rc=$?; one=$(secs "$t")
if [ $rc -ne 0 ] && less "$one" "$whole"; then echo "PASS single test, still red:       ${one}s, full suite not started"; else echo "FAIL red loop: rc=$rc ${one}s vs ${whole}s"; fail=1; fi

# After the fix: single test green, then the full suite exactly once.
t=$(date +%s.%N); out=$(FIXED=1 ./one_test_first.sh "$single" "$full"); rc=$?; end=$(secs "$t")
if [ $rc -eq 0 ] && echo "$out" | grep -q "Running the full suite once"; then echo "PASS after the fix: single + one full run, ${end}s, green"; else echo "FAIL fixed loop rc=$rc"; fail=1; fi
exit $fail
