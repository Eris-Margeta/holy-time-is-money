#!/usr/bin/env bash
# Pass reuse and changed-path selection in a throwaway git repository.
set -u
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
export GREEN_CACHE="$work/green" TOOLCHAIN="echo toolchain-1"
cd "$work" && git init -q repo && cd repo
git config user.name demo && git config user.email demo@example.invalid
mkdir backend web docs
echo 'fn main() {}' > backend/main.rs; echo 'export {}' > web/app.js; echo '# Docs' > docs/guide.md
git add . && git commit -qm "first"

fail=0; runs="$work/runs"; : > "$runs"
job() { "$here/green_cache.sh" "$@"; }
backend() { job backend-tests backend -- sh -c "echo ran >> '$runs'"; }
count() { wc -l < "$runs" | tr -d ' '; }
expect() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1 (got $2, wanted $3)"; fail=1; fi; }

backend > /dev/null;                expect "first run executes the job" "$(count)" 1
out=$(backend);                      expect "same inputs: skipped" "$(count)" 1
case "$out" in SKIP*) echo "     $out" ;; *) echo "FAIL no SKIP line"; fail=1 ;; esac

echo '# Docs, edited' > docs/guide.md; git commit -qam "docs only"
backend > /dev/null;                expect "a docs-only commit does not rerun backend tests" "$(count)" 1

echo 'fn main() { println!("hi"); }' > backend/main.rs
backend > /dev/null;                expect "an uncommitted backend edit reruns them" "$(count)" 2
git commit -qam "backend change"
backend > /dev/null;                expect "committing the same content does not" "$(count)" 2

TOOLCHAIN="echo toolchain-2" backend > /dev/null
                                     expect "a toolchain upgrade reruns them" "$(count)" 3
NO_CACHE=1 backend > /dev/null;     expect "NO_CACHE=1 (release, evidence) always runs" "$(count)" 4

job web-tests web -- sh -c "echo ran >> '$runs'; exit 1" > /dev/null
job web-tests web -- sh -c "echo ran >> '$runs'; exit 1" > /dev/null; rc=$?
expect "a red job is never cached: it ran twice" "$(count)" 6
expect "and its exit code comes through" "$rc" 1
exit $fail
