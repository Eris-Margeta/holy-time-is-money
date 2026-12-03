#!/usr/bin/env bash
# Three tests: one stable, one broken, one that fails every third run.
set -u
cd "$(dirname "$0")"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
fail=0
q="$work/quarantine.tsv"
# A deterministic stand-in for a race: fails on every third call.
cat > "$work/every_third.sh" <<'EOF'
#!/usr/bin/env bash
n=$(( $(cat "$1" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$1"
[ $(( n % 3 )) -ne 0 ]
EOF
chmod +x "$work/every_third.sh"

out=$(./flaky_evidence.sh test_login 9 "$q" -- true); rc=$?
[ $rc -eq 0 ] && echo "PASS $out" || { echo "FAIL stable green: $out"; fail=1; }

out=$(./flaky_evidence.sh test_export 9 "$q" -- false); rc=$?
[ $rc -eq 1 ] && echo "PASS $out" || { echo "FAIL stable red: $out"; fail=1; }

out=$(./flaky_evidence.sh test_checkout 9 "$q" -- "$work/every_third.sh" "$work/counter"); rc=$?
case "$out" in *"test_checkout FLAKY pass=6 fail=3 of 9"*) [ $rc -eq 2 ] && echo "PASS $out" ;; *) echo "FAIL flaky: $out (rc=$rc)"; fail=1 ;; esac

if [ "$(wc -l < "$q" | tr -d ' ')" -eq 1 ] && grep -q "test_checkout FLAKY" "$q"; then
  echo "PASS only the flaky test is in the quarantine file, with its numbers"
else echo "FAIL quarantine file: $(cat "$q" 2>/dev/null)"; fail=1; fi
exit $fail
