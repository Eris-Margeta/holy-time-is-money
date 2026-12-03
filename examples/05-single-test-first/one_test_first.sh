#!/usr/bin/env bash
# Reproduce ONE failing test until it is green; only then run the full suite, once.
#
#   one_test_first.sh "<command for the single test>" "<command for the full suite>"
#
# While the single test is red, this exits non-zero in the time of one test:
# fix, run again. The full suite is paid for once, at the end.
set -u
single=$1; full=$2
if ! bash -c "$single"; then
  echo "one_test_first: the single test is still red. Fix it and run this again; the full suite was not started."
  exit 1
fi
echo "one_test_first: the single test is green. Running the full suite once."
bash -c "$full"
