#!/usr/bin/env bash
# Opens each downloaded database in mcpd and counts the runs in it.
set -euo pipefail
found=0
for folder in "$1"/*/; do
  mcpd --listen 127.0.0.1:4999 --data "$folder/mcpd.db" > mcpd.log 2>&1 &
  pid=$!
  curl -sf --retry 50 --retry-delay 1 --retry-all-errors -o /dev/null http://127.0.0.1:4999/readyz
  runs="$(curl -sf 'http://127.0.0.1:4999/v1/api/traces?project=*&limit=500' | jq '.traces | length')"
  kill "$pid"
  wait "$pid" || true
  echo "$folder has $runs runs"
  [ "$runs" -gt 0 ]
  found=$((found + 1))
done
[ "$found" -ge 7 ]
