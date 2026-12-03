#!/usr/bin/env bash
# Skip a job that already passed on identical INPUTS.
#
#   green_cache.sh <job> <input paths...> -- <command...>
#
# Key = job name + the content hashes of the files the job reads + the versions
# of the tools it uses. Same key, same result. Only a pass is stored.
# The input paths double as changed-path selection: a job whose inputs did
# not change keeps its key and is skipped, whatever else the commit touched.
#
#   GREEN_CACHE=dir   where markers live (default ~/.cache/green)
#   NO_CACHE=1        run for real and refresh the marker (release, evidence)
#   TOOLCHAIN="..."   commands whose output identifies the tools (default below)
set -u
job=$1; shift
inputs=()
while [ $# -gt 0 ] && [ "$1" != "--" ]; do inputs+=("$1"); shift; done
shift # the "--"
cache=${GREEN_CACHE:-$HOME/.cache/green}
mkdir -p "$cache"

# A compiler upgrade must change the key, or it would be served stale greens.
tool=$( { eval "${TOOLCHAIN:-node --version; python3 --version}"; } 2>&1 | git hash-object --stdin | cut -c1-12 )

# The key is built from CONTENT, never from time or commit id: every tracked or
# new (not ignored) file under the inputs, hashed as it is on disk right now.
# A rebase, an amended message or a commit of the same bytes keeps the key;
# an uncommitted edit changes it.
files=$(git ls-files -co --exclude-standard -- "${inputs[@]}" | sort -u | while read -r f; do [ -f "$f" ] && echo "$f"; done)
key=$( {
  echo "job=$job tool=$tool"
  echo "$files"
  [ -n "$files" ] && echo "$files" | git hash-object --stdin-paths   # one process for all files
} | git hash-object --stdin | cut -c1-24 )
marker="$cache/$job-$key"

if [ -z "${NO_CACHE:-}" ] && [ -e "$marker" ]; then
  echo "SKIP $job (green for identical inputs, key $key)"
  exit 0
fi
"$@"; rc=$?
if [ $rc -eq 0 ]; then : > "$marker"; fi   # red is never stored
exit $rc
