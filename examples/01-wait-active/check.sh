#!/usr/bin/env bash
# Three runs that show the whole behaviour. Takes about 12 seconds.
set -u
cd "$(dirname "$0")"
if [ "$(uname -s)" != "Linux" ]; then echo "SKIP 01-wait-active (the reference script reads /proc; use the CLI on macOS)"; exit 0; fi
fail=0
now() { date +%s.%N; }
took() { awk -v a="$1" -v b="$(now)" 'BEGIN { printf "%.1f", b - a }'; }
between() { awk -v x="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(x >= lo && x <= hi) }'; }

# 1. Idle past the limit: killed at the limit, like timeout(1).
t=$(now); ./wait_active.py --limit 2 --idle 2 -- sleep 30 2>/dev/null; rc=$?; s=$(took "$t")
if [ $rc -eq 124 ] && between "$s" 1.9 4; then echo "PASS idle command killed at the limit      (rc=$rc, ${s}s)"; else echo "FAIL idle: rc=$rc after ${s}s"; fail=1; fi

# 2. Still working past the limit: allowed to finish. timeout(1) would have killed it at 2 s.
t=$(now); ./wait_active.py --limit 2 --idle 2 -- python3 -c 'import time
t = time.time()
while time.time() - t < 4: pass
raise SystemExit(7)' 2>/dev/null; rc=$?; s=$(took "$t")
if [ $rc -eq 7 ] && between "$s" 3.9 7; then echo "PASS working command ran past the limit     (rc=$rc, its own exit code, ${s}s)"; else echo "FAIL busy: rc=$rc after ${s}s"; fail=1; fi

# 3. Busy forever: the hard cap (2 x 2 s here) still stops it.
t=$(now); ./wait_active.py --limit 2 --idle 2 --hard-mult 2 -- python3 -c 'while True: pass' 2>/dev/null; rc=$?; s=$(took "$t")
if [ $rc -eq 124 ] && between "$s" 3.9 7; then echo "PASS spinning command stopped at hard cap   (rc=$rc, ${s}s)"; else echo "FAIL spin: rc=$rc after ${s}s"; fail=1; fi

exit $fail
