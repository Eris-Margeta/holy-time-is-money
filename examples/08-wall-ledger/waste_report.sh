#!/usr/bin/env bash
# Rank waste from a wall-time ledger. Plain awk, no dependencies.
#
#   waste_report.sh [ledger file]
#
# Three kinds, each a sum of real seconds from the ledger:
#   repeat   runs after a green run with the same label and input key
#   killed   runs ended by a time limit (exit code 124)
#   red      runs that ended red (an upper bound: not all of it is avoidable)
set -u
ledger=${1:-.htim/ledger.tsv}
awk -F '\t' '
  /^#/ || NF < 5 { next }
  {
    label = $2; key = $3; secs = $4; rc = $5
    total += secs; runs++
    if (rc == 124)      { waste["killed", label] += secs; n["killed", label]++ }
    else if (rc != 0)   { waste["red", label] += secs;    n["red", label]++ }
    if (key != "-" && key != "dirty") {
      if (green[label, key]) { waste["repeat", label] += secs; n["repeat", label]++ }
      if (rc == 0) green[label, key] = 1
    }
  }
  END {
    printf "%d runs, %.1f s of wall time in the ledger\n", runs, total
    for (k in waste) { split(k, p, SUBSEP); printf "%10.1f s  %-7s %-14s %d run(s)\n", waste[k], p[1], p[2], n[k] | "sort -rn" }
    close("sort -rn")
  }
' "$ledger"
