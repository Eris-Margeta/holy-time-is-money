#!/usr/bin/env bash
# Run shards in parallel; at the first red one, stop the rest.
#
#   failfast.sh [--no-fail-fast] <command for shard 1> <command for shard 2> ...
#
# Each shard runs in its own process group (setsid), so stopping a shard stops
# everything it started, and nothing that it did not. The script never kills
# by name: only the groups it created itself.
# Needs bash 5.1+ (wait -n -p) and setsid (util-linux; on macOS: brew install util-linux bash).
set -u
failfast=1
if [ "${1:-}" = "--no-fail-fast" ]; then failfast=0; shift; fi

pids=(); names=()
for cmd in "$@"; do
  setsid bash -c "$cmd" &
  pids+=($!); names+=("$cmd")
done

rc=0; left=${#pids[@]}
while [ "$left" -gt 0 ]; do
  wait -n -p done_pid "${pids[@]}"; code=$?
  left=$((left - 1))
  for i in "${!pids[@]}"; do
    if [ "${pids[$i]}" = "${done_pid:-}" ]; then
      if [ $code -eq 0 ]; then echo "green: ${names[$i]}"; else echo "RED ($code): ${names[$i]}"; fi
      unset 'pids[i]'
    fi
  done
  if [ $code -ne 0 ]; then
    rc=$code
    if [ $failfast -eq 1 ] && [ "$left" -gt 0 ]; then
      echo "fail-fast: stopping $left shard(s) that can no longer change the result"
      for p in "${pids[@]}"; do kill -TERM -- "-$p" 2>/dev/null; done
      wait
      break
    fi
  fi
done
exit $rc
