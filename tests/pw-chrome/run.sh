#!/usr/bin/env bash

set -euo pipefail

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
test_root="$repo_root/tests/pw-chrome"

python3 -m unittest discover -s "$test_root" -p 'test_*.py' -v
bash "$test_root/pw_chrome_test.sh"
if command -v node >/dev/null 2>&1; then
  node --check "$repo_root/skills/pw-chrome/scripts/pw-helper.mjs"
  node --check "$repo_root/skills/pw-chrome/scripts/pw-cdp-broker.mjs"
  node "$test_root/pw_helper_test.mjs"
  node "$test_root/pw_cdp_broker_test.mjs"
else
  echo "SKIP: node unavailable; skip pw_helper_test.mjs and pw_cdp_broker_test.mjs" >&2
fi
