#!/usr/bin/env bash
# Decide "flaky" from evidence, not from a feeling: run one test N times on
# unchanged input and count.
#
#   flaky_evidence.sh <test id> <n> [quarantine file] -- <command that runs that one test>
#
# Prints one line and, when the test both passed and failed, appends it to the
# quarantine file:
#
#   <date> <test id> FLAKY pass=<p> fail=<f> of <n> input=<key>
#
# A test that fails every time is not flaky, it is broken: STABLE-RED, exit 1.
# Exit 0 stable green, 1 stable red, 2 flaky.
set -u
id=$1; n=$2; shift 2
quarantine=quarantine.tsv
if [ "$1" != "--" ]; then quarantine=$1; shift; fi
shift
key=$(git rev-parse --short=12 'HEAD^{tree}' 2>/dev/null || echo "-")
pass=0; fail=0
for _ in $(seq "$n"); do
  if "$@" > /dev/null 2>&1; then pass=$((pass + 1)); else fail=$((fail + 1)); fi
done
if [ $fail -eq 0 ]; then echo "$id STABLE-GREEN pass=$pass of $n"; exit 0; fi
if [ $pass -eq 0 ]; then echo "$id STABLE-RED fail=$fail of $n (broken, not flaky: fix it, do not quarantine it)"; exit 1; fi
line="$(date -u +%Y-%m-%d) $id FLAKY pass=$pass fail=$fail of $n input=$key"
echo "$line"
echo "$line" >> "$quarantine"
exit 2
