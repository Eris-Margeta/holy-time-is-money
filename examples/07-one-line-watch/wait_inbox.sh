#!/usr/bin/env bash
# Block until the inbox has lines we have not seen, then print them, capped.
#
#   wait_inbox.sh <inbox file> <max seconds> [max lines, default 8]
#
# Remembers how far it has read in <inbox>.seen. Prints at most <max lines>
# lines of at most 200 characters, then "+K more". Exit 0 with news, 124
# without. This is the whole cost of watching: a few hundred bytes per event,
# nothing while nothing happens.
set -u
inbox=$1; max=$2; cap=${3:-8}
seen=0; [ -f "$inbox.seen" ] && seen=$(cat "$inbox.seen")
end=$(( $(date +%s) + max ))
while :; do
  total=0; [ -f "$inbox" ] && total=$(wc -l < "$inbox" | tr -d ' ')
  if [ "$total" -gt "$seen" ]; then
    new=$(( total - seen ))
    tail -n "$new" "$inbox" | head -n "$cap" | cut -c1-200
    [ "$new" -gt "$cap" ] && echo "+$(( new - cap )) more"
    echo "$total" > "$inbox.seen"
    exit 0
  fi
  [ "$(date +%s)" -ge "$end" ] && exit 124
  sleep 0.5
done
