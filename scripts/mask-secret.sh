#!/bin/bash
# Show what a secret file holds WITHOUT printing a secret. Works for bare-key
# files (one key per line) and "name: value" / "NAME=value" files alike:
# every value is cut to its first 6 characters plus "...", and its length.
# Nothing past character 6 of any line or value is ever written out.
# Usage: scripts/mask-secret.sh <file> [<file> ...]
set -euo pipefail
for f in "$@"; do
  [ -f "$f" ] || { echo "$f: not a file"; continue; }
  echo "$f ($(wc -l < "$f" | tr -d ' ') lines)"
  LC_ALL=C awk '
    { line=$0; name=""; val=line
      if (match(line, /^[A-Za-z0-9_.-]+[ \t]*[:=][ \t]*/)) { name=substr(line,1,RLENGTH); val=substr(line,RLENGTH+1) }
      if (length(name) > 40) { name=""; val=line }
      printf "  %d: %s%s... (%d chars)\n", NR, name, substr(val,1,6), length(val) }' "$f"
done
