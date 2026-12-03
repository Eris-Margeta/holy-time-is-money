#!/usr/bin/env bash
# The run-twice test every cache should have, plus the bug it catches.
set -u
cd "$(dirname "$0")"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/pages"
for i in $(seq -w 1 25); do echo "<html><title>Page $i</title><body>$i</body></html>" > "$work/pages/p$i.html"; done
fail=0
expect() { # expect <label> <actual line> <wanted line>
  if [ "$2" = "$3" ]; then echo "PASS $1: $2"; else echo "FAIL $1: got '$2', wanted '$3'"; fail=1; fi
}
ms() { echo $(( ($(date +%s%N) - $1) / 1000000 )); }

t=$(date +%s%N); out=$(node run_checks.mjs "$work/pages" "$work/cache" | tail -1); cold=$(ms "$t")
expect "run 1 (cold)          " "$out" "page cache hits=0 misses=25 stored=25"

t=$(date +%s%N); out=$(node run_checks.mjs "$work/pages" "$work/cache" | tail -1); warm=$(ms "$t")
expect "run 2 (nothing changed)" "$out" "page cache hits=25 misses=0 stored=0"
echo "     wall: run 1 ${cold} ms, run 2 ${warm} ms"

echo "<html><title>Page 07, edited</title></html>" > "$work/pages/p07.html"
out=$(node run_checks.mjs "$work/pages" "$work/cache" | tail -1)
expect "one page edited        " "$out" "page cache hits=24 misses=1 stored=1"

echo "<html><body>no title</body></html>" > "$work/pages/p09.html"
node run_checks.mjs "$work/pages" "$work/cache" > "$work/red.out"; rc=$?
expect "a red page (rc=$rc)      " "$(tail -1 "$work/red.out")" "page cache hits=24 misses=1 stored=0"
out=$(node run_checks.mjs "$work/pages" "$work/cache" | tail -1)
expect "red is checked again   " "$out" "page cache hits=24 misses=1 stored=0"
echo "<html><title>Page 09</title></html>" > "$work/pages/p09.html"

# The cautionary case: the write path silently does nothing. Every run is green.
# Only the counters show it, and only a run-twice assertion fails on it.
BROKEN_WRITE=1 node run_checks.mjs "$work/pages" "$work/broken" > /dev/null
out=$(BROKEN_WRITE=1 node run_checks.mjs "$work/pages" "$work/broken" | tail -1)
expect "broken write path      " "$out" "page cache hits=0 misses=25 stored=0"
case "$out" in
  *"hits=0 "*) echo "PASS the run-twice assertion catches it: run 2 has hits=0 although both runs were green" ;;
  *) echo "FAIL the broken cache was not detected"; fail=1 ;;
esac
exit $fail
