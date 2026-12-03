#!/usr/bin/env bash
# Start long work detached, with its output in a file, and get ONE line when it ends.
#
#   run_detached.sh <id> <inbox file> <log file> -- <command...>
#
# Returns at once. The command runs in its own session, so the caller (an
# agent turn, an SSH session, a CI step with a time limit) can end without
# killing it. When the command ends, exactly one line is appended to the inbox:
#
#   <time> <id> DID|DIDNT rc=<n> wall=<s>s <last line of output>
#
# The watcher waits on the inbox (see wait_inbox.sh). Nobody reads the log
# unless the line says DIDNT.
set -u
id=$1; inbox=$2; log=$3; shift 4
(
  t0=$(date +%s)
  "$@" > "$log" 2>&1; rc=$?
  verdict=DID; [ $rc -ne 0 ] && verdict=DIDNT
  last=$(tail -n 1 "$log" | cut -c1-120)
  # One short write: appends from several jobs do not interleave.
  printf '%s %s %s rc=%d wall=%ds %s\n' "$(date -u +%H:%M:%S)" "$id" "$verdict" "$rc" "$(( $(date +%s) - t0 ))" "$last" >> "$inbox"
) < /dev/null > /dev/null 2>&1 &
disown
echo "started $id (log: $log)"
