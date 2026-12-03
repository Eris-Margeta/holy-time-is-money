#!/usr/bin/env bash
# Wait for a state file to change instead of sleeping a fixed time.
#
#   wait_for_change.sh <file> <max seconds> [poll seconds, default 1]
#
# Returns 0 the moment the file is created, removed, or rewritten; 124 when
# <max seconds> pass without a change. Replace `sleep 120` with
# `wait_for_change.sh state.json 120`: the worst case stays the same, the
# usual case becomes the poll interval.
set -u
file=$1; max=$2; poll=${3:-1}
sig() { stat -c '%s:%Y:%i' "$file" 2>/dev/null || stat -f '%z:%m:%i' "$file" 2>/dev/null || echo absent; }
before=$(sig)
end=$(( $(date +%s) + max ))
while [ "$(date +%s)" -lt "$end" ]; do
  [ "$(sig)" != "$before" ] && exit 0
  sleep "$poll"
done
[ "$(sig)" != "$before" ] && exit 0
exit 124
