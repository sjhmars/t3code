#!/usr/bin/env bash
set -euo pipefail
base="$1"
echo 'Building desktop'
vp run build:desktop
echo 'Checking T1 features'
mapfile -t tests < <(node -p "require('/control/scripts/t1-sync/t1-protection.json').tests.join('\n')")
test "${#tests[@]}" -gt 0
vp test run "${tests[@]}" --reporter=default --reporter=json --outputFile.json=/tmp/t1-tests.json
node /control/scripts/t1-sync/sync.mjs check-tests /tmp/t1-tests.json
vp run i18n:check
echo 'Checking all changes'
vp run check:changed "$base" --timeout 3600
