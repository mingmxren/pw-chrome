#!/usr/bin/env bash

set -euo pipefail

repo_root=$(cd "$(dirname "$0")/../.." && pwd)
PW_CHROME_SCRIPT="$repo_root/skills/pw-chrome/scripts/pw-chrome"

if ! command -v jq >/dev/null 2>&1; then
  echo "SKIP: jq unavailable; skip pw_chrome_test.sh" >&2
  exit 0
fi

PASS=0
FAIL=0

assert_true() {
  local expr=$1
  local desc=$2
  if eval "$expr"; then
    echo "  PASS: $desc"
    PASS=$((PASS + 1))
  else
    echo "  FAIL: $desc" >&2
    FAIL=$((FAIL + 1))
  fi
}

TMP_BASE="${TMPDIR:-/tmp}"
TMP_BASE="${TMP_BASE%/}"
TMP_DIR=$(mktemp -d "${TMP_BASE}/pw-chrome-test.XXXXXX")
TMP_DIR=$(cd "$TMP_DIR" && pwd)
trap 'rm -rf "$TMP_DIR"' EXIT

CHROME_UD="$TMP_DIR/chrome"
FAKE_BIN="$TMP_DIR/bin"
CFG="$TMP_DIR/config.json"
LOCAL_CFG="$TMP_DIR/config.local.json"
TOKENS="$TMP_DIR/tokens.env"
LOG="$TMP_DIR/calls.log"
STATE="$TMP_DIR/state"

mkdir -p \
  "$CHROME_UD/Default/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm" \
  "$CHROME_UD/Profile 14/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm" \
  "$CHROME_UD/Profile 2/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm" \
  "$FAKE_BIN"

cat > "$CHROME_UD/Local State" <<'EOF'
{"profile":{"info_cache":{"Default":{"name":"Person 1"},"Profile 14":{"name":"Work"},"Profile 2":{"name":"工作"}}}}
EOF

cat > "$FAKE_BIN/playwright-cli" <<'EOF'
#!/usr/bin/env sh
if [ "$1" = "list" ] && [ "$2" = "--json" ]; then
    if [ "${PW_TEST_LOG_LIST:-0}" = "1" ]; then
        printf 'LIST=%s\n' "$*" >> "$PW_TEST_LOG"
    fi
    if [ -n "${PW_TEST_OPEN_FILE:-}" ] && [ -f "$PW_TEST_OPEN_FILE" ]; then
        printf '{"browsers":[{"name":"%s","status":"open"}]}\n' "$(cat "$PW_TEST_OPEN_FILE")"
    elif [ -n "${PW_TEST_OPEN_SESSIONS:-}" ]; then
        printf '{"browsers":[%s]}\n' "$PW_TEST_OPEN_SESSIONS"
    else
        printf '{"browsers":[]}\n'
    fi
    exit 0
fi
if [ "$1" = "list" ] && [ "$2" = "--all" ] && [ "$3" = "--json" ]; then
    if [ -n "${PW_TEST_SERVERS_JSON:-}" ]; then
        printf '{"browsers":[],"servers":[%s]}\n' "$PW_TEST_SERVERS_JSON"
    else
        printf '{"browsers":[],"servers":[]}\n'
    fi
    exit 0
fi
if [ -n "${PW_TEST_FAIL_NOT_OPEN_ONCE:-}" ] && [ -f "$PW_TEST_FAIL_NOT_OPEN_ONCE" ]; then
    case "$1" in
        -s=*)
            rm -f "$PW_TEST_FAIL_NOT_OPEN_ONCE"
            printf "The browser '%s' is not open, please run open first\n" "${1#-s=}" >&2
            exit 1
            ;;
    esac
fi
if [ "$1" = "attach" ] && [ -n "${PW_TEST_OPEN_FILE:-}" ]; then
    sleep 0.3
    for arg in "$@"; do
        case "$arg" in
            --session=*) printf '%s' "${arg#--session=}" > "$PW_TEST_OPEN_FILE" ;;
        esac
    done
fi
printf 'CWD=%s|ARGS=%s|DIR=%s|UD=%s|BG=%s|TOK=%s|OUT=%s|INIT=%s|RESUME=%s\n' \
    "$PWD" "$*" "${PLAYWRIGHT_MCP_PROFILE_DIR_NAME:-}" "${PLAYWRIGHT_MCP_USER_DATA_DIR:-}" \
    "${PLAYWRIGHT_MCP_BACKGROUND:-}" "${PLAYWRIGHT_MCP_EXTENSION_TOKEN:-}" \
    "${PLAYWRIGHT_MCP_OUTPUT_DIR:-}" "${PLAYWRIGHT_MCP_INIT_SCRIPT:-}" \
    "${PLAYWRIGHT_MCP_RESUME_SESSION:-}" >> "$PW_TEST_LOG"
EOF
chmod +x "$FAKE_BIN/playwright-cli"

CLEAN_ENV=(env -u ANTIGRAVITY_CONVERSATION_ID -u CODEX_THREAD_ID -u CLAUDE_SESSION_ID -u PLAYWRIGHT_MCP_INIT_SCRIPT -u PW_CHROME_STOP_HOOK_RUNTIME "PW_CHROME_STATE_DIR=$STATE")

echo "=== Running pw_chrome_test.sh ==="

# 1. init creates 0600 tokens.env from discovered local profiles and is idempotent.
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" \
  bash "$PW_CHROME_SCRIPT" init >/dev/null
tok_mode=$(/usr/bin/stat -f '%Lp' "$TOKENS" 2>/dev/null || stat -c '%a' "$TOKENS")
assert_true '[[ "$tok_mode" == "600" ]] && grep -q "^Person 1=$" "$TOKENS" && grep -q "^Work=$" "$TOKENS"' \
  "init creates 0600 tokens.env from discovered local profiles"

cat > "$TOKENS" <<'EOF'
Person 1=tok-home-default
Work=tok-work-123
Profile 2=tok-zh-456
EOF
chmod 600 "$TOKENS"

"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" \
  bash "$PW_CHROME_SCRIPT" init >/dev/null
assert_true 'grep -q "^Person 1=tok-home-default$" "$TOKENS" && grep -q "^Work=tok-work-123$" "$TOKENS"' \
  "init preserves existing tokens"

# 1b. init prints Chrome Web Store URL when no profile has Playwright Extension installed.
NO_EXT_UD="$TMP_DIR/chrome-no-ext"
mkdir -p "$NO_EXT_UD/Default"
cat > "$NO_EXT_UD/Local State" <<'EOF'
{"profile":{"info_cache":{"Default":{"name":"Person 1"}}}}
EOF
init_no_ext_out=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$NO_EXT_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TMP_DIR/no-ext-tokens.env" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" \
  bash "$PW_CHROME_SCRIPT" init)
assert_true '[[ "$init_no_ext_out" == *"chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm"* ]]' \
  "init includes Chrome Web Store URL when extension is not detected"

# 2. Portable defaults: Default allowed when unconfigured, idle-timeout=3600000, init-session.js injected.
: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" run Default goto https://home.example >/dev/null 2>"$TMP_DIR/home.err"
home_calls=$(cat "$LOG")
assert_true '[[ "$home_calls" == *"ARGS=attach --extension=chrome --session=person-1 --session-color="*" --idle-timeout=3600000|DIR=Default|"* && "$home_calls" == *"|BG=1|TOK=tok-home-default|OUT=${TMP_DIR}/cache/pw-chrome|INIT=${TMP_DIR}/cache/pw-chrome/init-session.js"* && -f "${TMP_DIR}/cache/pw-chrome/init-session.js" && "$home_calls" == *"ARGS=-s=person-1 goto https://home.example|"* ]]' \
  "default config allows Default, sets idle-timeout, and injects init-session.js"
assert_true 'grep -q "beforeunload" "${TMP_DIR}/cache/pw-chrome/init-session.js" && grep -q "__pwChromeOpenedWindows" "${TMP_DIR}/cache/pw-chrome/init-session.js"' \
  "init-session.js includes beforeunload suppression and popup tracking"

: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" attach Default --allow-beforeunload --idle-timeout 0 >/dev/null 2>/dev/null
allow_bu_calls=$(cat "$LOG")
assert_true '[[ "$allow_bu_calls" != *"--idle-timeout"* && "$allow_bu_calls" == *"|INIT=${TMP_DIR}/cache/pw-chrome/track-popups.js"* ]] && ! grep -q "beforeunload" "${TMP_DIR}/cache/pw-chrome/track-popups.js" && grep -q "__pwChromeOpenedWindows" "${TMP_DIR}/cache/pw-chrome/track-popups.js"' \
  "--allow-beforeunload --idle-timeout 0 keeps popup tracking without beforeunload suppression"

: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" attach Default --allow-beforeunload --no-close-popups >/dev/null 2>/dev/null
no_init_calls=$(cat "$LOG")
assert_true '[[ "$no_init_calls" == *"|INIT=|RESUME=" ]]' \
  "--allow-beforeunload --no-close-popups injects no init script"

: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$TMP_DIR/missing-config.json" \
  PW_CHROME_LOCAL_CONFIG_FILE="$TMP_DIR/missing-local.json" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" run "工作" tab-list >/dev/null 2>/dev/null
zh_calls=$(cat "$LOG")
assert_true '[[ "$zh_calls" == *"--session=profile-2"* && "$zh_calls" == *"|DIR=Profile 2|"* && "$zh_calls" == *"|TOK=tok-zh-456|"* ]]' \
  "non-ASCII display name falls back to portable session name"

# 3. Layered config.json + config.local.json, protected profile guardrail, @default, aliases, colors.
cat > "$CFG" <<'EOF'
{
  "protected_profiles": ["Default"],
  "session_colors": {
    "Default": "red"
  }
}
EOF
cat > "$LOCAL_CFG" <<'EOF'
{
  "browser": "chrome-beta",
  "default_profile": "mainwork",
  "aliases": {
    "mainwork": "Profile 14"
  },
  "session_colors": {
    "Work": "purple"
  }
}
EOF

profiles_out=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" profiles)
assert_true '[[ "$profiles_out" == *"Default"*"Person 1"*"yes"*"set"*"protected"* && "$profiles_out" == *"Profile 14"*"Work"*"yes"*"set"*"-"* && "$profiles_out" != *"tok-home-default"* ]]' \
  "profiles shows guard state without leaking tokens"

cfg_out=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" config)
assert_true 'jq -e '\''.browser == "chrome-beta" and .default_profile == "mainwork" and .session_scope == "auto" and .suppress_beforeunload == true and .close_popups == true and .idle_timeout_ms == 3600000 and (.protected_profiles | index("Default") != null)'\'' <<<"$cfg_out" >/dev/null 2>&1 && [[ "$cfg_out" != *"tok-"* ]]' \
  "config merges base and local files without leaking tokens"

: > "$LOG"
set +e
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  bash "$PW_CHROME_SCRIPT" attach "Person 1" >/dev/null 2>&1
prot_rc=$?
set -e
assert_true '(( prot_rc != 0 )) && [[ ! -s "$LOG" ]]' \
  "protected profile is blocked without --allow-personal"

: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" run @default goto https://example.com >/dev/null 2>"$TMP_DIR/run.err"
alias_calls=$(cat "$LOG")
assert_true '[[ "$alias_calls" == *"ARGS=attach --extension=chrome-beta --session=work --session-color=purple --idle-timeout=3600000|DIR=Profile 14|"* && "$alias_calls" == *"|BG=1|TOK=tok-work-123|OUT=${TMP_DIR}/cache/pw-chrome|INIT=${TMP_DIR}/cache/pw-chrome/init-session.js"* && "$alias_calls" == *"ARGS=-s=work goto https://example.com|"* && "$(cat "$TMP_DIR/run.err")" == "pw-chrome: attached session '\''work'\'' -> Chrome '\''Work'\'' (Profile 14)" ]]' \
  "@default resolves alias and local browser/color overrides"

# 4. Concurrent conversations isolate automatically; --shared-session opts out.
: > "$LOG"
rm -rf "$STATE/sessions"
"${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="db16c18d-9a06-470d-a3c3-3b6203de0607" \
  PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" run Work tab-list >/dev/null 2>/dev/null
"${CLEAN_ENV[@]}" CODEX_THREAD_ID="18c77a72-6ff4-43b0-bba6-bad77f25fe77" \
  PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" run Work tab-list >/dev/null 2>/dev/null
"${CLEAN_ENV[@]}" CODEX_THREAD_ID="18c77a72-6ff4-43b0-bba6-bad77f25fe77" \
  PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" run Work --shared-session tab-list >/dev/null 2>/dev/null
iso_calls=$(cat "$LOG")
assert_true '[[ "$iso_calls" == *"--session=work-db16c1"* && "$iso_calls" == *"--session=work-18c77a"* && "$iso_calls" == *"--session=work --session-color=purple"* ]]' \
  "concurrent agent conversations auto-isolate and support --shared-session"

# 5. Multi-runtime stop-hook and detach --close-tabs.
WORK_A="$TMP_DIR/work-a"
WORK_B="$TMP_DIR/work-b"
mkdir -p "$WORK_A" "$WORK_B"
rm -rf "$STATE"

(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-stop-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=temp-task tab-list >/dev/null 2>/dev/null
)
(
  cd "$WORK_B"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-stop-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=handoff-tab --foreground >/dev/null 2>/dev/null
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-stop-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=handoff-tab snapshot >/dev/null 2>/dev/null
)

: > "$LOG"
hook_fast=$("${CLEAN_ENV[@]}" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"conversationId":"conv-unrelated","fullyIdle":true,"terminationReason":"NO_TOOL_CALL"}')
assert_true '[[ "$hook_fast" == "{\"decision\":\"allow\"}" && ! -s "$LOG" ]]' \
  "stop-hook Antigravity fast-path allows immediately without spawning playwright-cli"

: > "$LOG"
hook_busy=$("${CLEAN_ENV[@]}" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"temp-task","status":"open"},{"name":"handoff-tab","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"conversationId":"conv-stop-1","fullyIdle":false,"terminationReason":"NO_TOOL_CALL"}')
assert_true '[[ "$hook_busy" == "{\"decision\":\"allow\"}" && ! -s "$LOG" && -d "$STATE/conversations/conv-stop-1" ]]' \
  "stop-hook defers cleanup while fullyIdle is false"

: > "$LOG"
hook_done=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"temp-task","status":"open"},{"name":"handoff-tab","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"conversationId":"conv-stop-1","fullyIdle":true,"terminationReason":"NO_TOOL_CALL"}')
stop_calls=$(cat "$LOG")
assert_true '[[ "$hook_done" == "{\"decision\":\"allow\"}" && "$stop_calls" == *"CWD=${WORK_A}|ARGS=-s=temp-task run-code "* && "$stop_calls" == *"CWD=${WORK_A}|ARGS=-s=temp-task detach --close-tabs|"* && "$stop_calls" == *"CWD=${WORK_B}|ARGS=-s=handoff-tab detach|"* && "$stop_calls" != *"handoff-tab detach --close-tabs"* && ! -d "$STATE/conversations/conv-stop-1" ]]' \
  "stop-hook closes temp popups/tabs, preserves --foreground tabs, and clears state"

# 5b. Claude Code & Codex stop-hook payloads emit {} and clean up session_id / thread_id.
(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" CLAUDE_SESSION_ID="claude-sess-42" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=cc-temp >/dev/null 2>/dev/null
)
: > "$LOG"
hook_claude=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"cc-temp","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"session_id":"claude-sess-42","hook_event_name":"Stop","stop_hook_active":false}')
claude_calls=$(cat "$LOG")
assert_true '[[ "$hook_claude" == "{}" && "$claude_calls" == *"ARGS=-s=cc-temp detach --close-tabs|"* && ! -d "$STATE/conversations/claude-sess-42" ]]' \
  "stop-hook auto-detects Claude Code payload, outputs {}, and cleans up session_id"

(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" CODEX_THREAD_ID="codex-thr-99" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=cx-temp >/dev/null 2>/dev/null
)
: > "$LOG"
hook_codex=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"cx-temp","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook --runtime codex <<<'{"thread_id":"codex-thr-99","hook_event_name":"Stop"}')
codex_calls=$(cat "$LOG")
assert_true '[[ "$hook_codex" == "{}" && "$codex_calls" == *"ARGS=-s=cx-temp detach --close-tabs|"* && ! -d "$STATE/conversations/codex-thr-99" ]]' \
  "stop-hook --runtime codex outputs {} and cleans up thread_id"

hook_claude_empty=$("${CLEAN_ENV[@]}" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" \
  bash "$PW_CHROME_SCRIPT" stop-hook --runtime claude </dev/null)
assert_true '[[ "$hook_claude_empty" == "{}" ]]' \
  "stop-hook --runtime claude outputs {} on empty stdin"

# 5c. Explicit detach --session=NAME --close-tabs without <profile>.
(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-detach-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=explicit-s >/dev/null 2>/dev/null
  : > "$LOG"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-detach-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
    PW_TEST_OPEN_SESSIONS='{"name":"explicit-s","status":"open"}' \
    bash "$PW_CHROME_SCRIPT" detach --session=explicit-s --close-tabs >/dev/null
)
detach_calls=$(cat "$LOG")
assert_true '[[ "$detach_calls" == *"ARGS=-s=explicit-s run-code "* && "$detach_calls" == *"ARGS=-s=explicit-s detach --close-tabs|"* && ! -d "$STATE/conversations/conv-detach-1" ]]' \
  "detach --session=NAME --close-tabs closes tracked popups and removes conversation state"

# 6. Concurrent cold-start attach serialization.
: > "$LOG"
RACE_OPEN="$TMP_DIR/race-open.txt"
rm -f "$RACE_OPEN"
(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" PW_TEST_OPEN_FILE="$RACE_OPEN" \
    XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=race-s tab-list >/dev/null 2>/dev/null &
  race_p1=$!
  "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" PW_TEST_OPEN_FILE="$RACE_OPEN" \
    XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=race-s tab-list >/dev/null 2>/dev/null &
  race_p2=$!
  wait "$race_p1" "$race_p2"
)
race_attaches=$(grep -c "ARGS=attach " "$LOG" || true)
race_cmds=$(grep -c "ARGS=-s=race-s tab-list|" "$LOG" || true)
assert_true '(( race_attaches == 1 && race_cmds == 2 ))' \
  "concurrent cold-start attaches serialize cleanly"

# 7. Warm hot-path skips list --json and auto-recovers when session exited externally.
(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=warm-s tab-list >/dev/null 2>/dev/null
  : > "$LOG"
  "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" PW_TEST_LOG_LIST=1 XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=warm-s eval 1+1 >/dev/null 2>/dev/null
)
warm_calls=$(cat "$LOG")
assert_true '[[ "$warm_calls" != *"LIST="* && "$warm_calls" != *"ARGS=attach "* && "$warm_calls" == *"ARGS=-s=warm-s eval 1+1|"* ]]' \
  "warm hot-path runs directly without spawning list --json"

STALE_ONCE="$TMP_DIR/stale-once"
: > "$STALE_ONCE"
: > "$LOG"
(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" PW_TEST_FAIL_NOT_OPEN_ONCE="$STALE_ONCE" \
    XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" run Work --session=warm-s eval 2+2 >/dev/null 2>/dev/null
)
stale_calls=$(cat "$LOG")
assert_true '[[ "$stale_calls" == *"ARGS=attach --extension=chrome-beta --session=warm-s"* && "$stale_calls" == *"ARGS=-s=warm-s eval 2+2|"* ]]' \
  "stale warm session auto-recovers and re-attaches"

# 8. endpoint exposes server socket metadata and registers conversation cleanup.
: > "$LOG"
ep_json=$(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ep-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    PW_TEST_SERVERS_JSON='{"title":"ep-s","endpoint":"/tmp/fake-pw.sock","playwrightLib":"/tmp/fake-pw-lib"}' \
    bash "$PW_CHROME_SCRIPT" endpoint Work --session=ep-s --json 2>/dev/null
)
ep_raw=$(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ep-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    PW_TEST_OPEN_SESSIONS='{"name":"ep-s","status":"open"}' \
    PW_TEST_SERVERS_JSON='{"title":"ep-s","endpoint":"/tmp/fake-pw.sock","playwrightLib":"/tmp/fake-pw-lib"}' \
    bash "$PW_CHROME_SCRIPT" endpoint Work --session=ep-s 2>/dev/null
)
assert_true '[[ "$ep_raw" == "/tmp/fake-pw.sock" ]] && jq -e '\''.session == "ep-s" and .endpoint == "/tmp/fake-pw.sock" and .playwright_lib == "/tmp/fake-pw-lib" and .profile_dir == "Profile 14" and .profile_name == "Work"'\'' <<<"$ep_json" >/dev/null 2>&1 && [[ -d "$STATE/conversations/conv-ep-1" ]]' \
  "endpoint exposes bound server socket metadata and registers conversation cleanup"

# 9. Three-state retention: --handoff (1-turn) vs --keep-open (sticky) vs --close-on-stop.
: > "$LOG"
(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ho-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=ho-s --handoff >/dev/null 2>/dev/null
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ho-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=deliv-s --keep-open >/dev/null 2>/dev/null
)
: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"ho-s","status":"open"},{"name":"deliv-s","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"conversationId":"conv-ho-1","fullyIdle":true}' >/dev/null
t1_stop=$(cat "$LOG")
assert_true '[[ "$t1_stop" == *"ARGS=-s=ho-s detach|"* && "$t1_stop" != *"ARGS=-s=ho-s detach --close-tabs"* && "$t1_stop" == *"ARGS=-s=deliv-s detach|"* && "$t1_stop" != *"ARGS=-s=deliv-s detach --close-tabs"* && ! -d "$STATE/conversations/conv-ho-1" ]]' \
  "Turn 1 stop-hook detaches --handoff and --keep-open without closing tabs"

(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ho-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    PW_TEST_OPEN_SESSIONS='{"name":"ho-s","status":"open"},{"name":"deliv-s","status":"open"}' \
    bash "$PW_CHROME_SCRIPT" run Work --session=ho-s tab-list >/dev/null 2>/dev/null
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ho-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    PW_TEST_OPEN_SESSIONS='{"name":"ho-s","status":"open"},{"name":"deliv-s","status":"open"}' \
    bash "$PW_CHROME_SCRIPT" run Work --session=deliv-s tab-list >/dev/null 2>/dev/null
)
: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"ho-s","status":"open"},{"name":"deliv-s","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"conversationId":"conv-ho-1","fullyIdle":true}' >/dev/null
t2_stop=$(cat "$LOG")
assert_true '[[ "$t2_stop" == *"ARGS=-s=ho-s detach --close-tabs|"* && "$t2_stop" == *"ARGS=-s=deliv-s detach|"* && "$t2_stop" != *"ARGS=-s=deliv-s detach --close-tabs"* ]]' \
  "Turn 2 stop-hook auto-closes consumed --handoff while keeping sticky --keep-open"

(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-ho-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    PW_TEST_OPEN_SESSIONS='{"name":"deliv-s","status":"open"}' \
    bash "$PW_CHROME_SCRIPT" run Work --session=deliv-s --close-on-stop tab-list >/dev/null 2>/dev/null
)
: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"deliv-s","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" stop-hook <<<'{"conversationId":"conv-ho-1","fullyIdle":true}' >/dev/null
t3_stop=$(cat "$LOG")
assert_true '[[ "$t3_stop" == *"ARGS=-s=deliv-s detach --close-tabs|"* ]]' \
  "--close-on-stop clears sticky deliverable and closes tabs at turn end"

# 10. Session mode --resume and --interactive (skips token + foreground).
: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" attach Work --session=resume-s --resume >/dev/null
resume_calls=$(cat "$LOG")
assert_true '[[ "$resume_calls" == *"ARGS=attach --extension=chrome-beta --session=resume-s "* && "$resume_calls" == *"|BG=1|TOK=tok-work-123|"* && "$resume_calls" == *"|RESUME=1"* ]]' \
  "--resume passes PLAYWRIGHT_MCP_RESUME_SESSION=1 with token and Tab Group"

assert_true '! "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" attach Work --session=bad-res --resume --no-tab-group >/dev/null 2>&1' \
  "--resume with --no-tab-group is rejected"

: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  bash "$PW_CHROME_SCRIPT" attach Work --session=pick-s --interactive >/dev/null
inter_calls=$(cat "$LOG")
assert_true '[[ "$inter_calls" == *"ARGS=attach --extension=chrome-beta --session=pick-s "* && "$inter_calls" == *"|BG=|TOK=|"* ]]' \
  "--interactive skips tokens.env and forces foreground picker UI"

# 11. All-Tabs CDP mode pre-flight, guardrails, zero-freeze broker, single-tab proxy, and --cdp-url.
FAKE_BROKER="$TMP_DIR/fake-broker.mjs"
BROKER_LOG="$TMP_DIR/broker.log"
cat > "$FAKE_BROKER" <<'EOF'
import fs from "node:fs";
const args = process.argv.slice(2);
const logFile = process.env.PW_TEST_BROKER_LOG;
if (logFile) fs.appendFileSync(logFile, args.join(" ") + "\n");
const cmd = args[0];
if (cmd === "tabs") {
  if (args.includes("--json")) {
    console.log(JSON.stringify({ ok: true, total: 2, matched: 2, count: 2, tabs: [{ index: 0, targetId: "T0001ABCDEF", shortId: "T0001ABC", title: "Home", url: "https://example.test" }] }));
  } else {
    console.log("IDX  CTX     ID        TITLE  URL\n0    CTX001  T0001ABC  Home   https://example.test");
  }
} else if (cmd === "focus") {
  console.log("focused [0] T0001ABC Home (https://example.test)");
} else if (cmd === "close") {
  console.log("closed [0] T0001ABC Home (https://example.test)");
} else if (cmd === "new") {
  console.log("opened TNEW0001 (TNEW0001) https://new.test");
} else if (cmd === "proxy-url") {
  console.log(JSON.stringify({
    ok: true,
    target: { index: 0, targetId: "T0001ABCDEF", shortId: "T0001ABC", title: "Home", url: "https://example.test" },
    wsUrl: "ws://127.0.0.1:45555/cdp/faketok/T0001ABCDEF"
  }));
} else if (cmd === "stop") {
  console.log(JSON.stringify({ ok: true, stopped: true }));
}
EOF

cfg_rd_off=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" config)
assert_true 'jq -e '\''.remote_debugging.available == false and .allow_all_tabs == false'\'' <<<"$cfg_rd_off" >/dev/null 2>&1' \
  "config reports remote_debugging.available=false when DevToolsActivePort is missing"

rd_err=""
rd_err=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" attach @all --unsafe-attach-all-tabs --allow-all-profiles 2>&1 || true)
assert_true '[[ "$rd_err" == *"DevToolsActivePort"* && "$rd_err" == *"chrome://inspect/#remote-debugging"* ]]' \
  "all-tabs attach fails with actionable chrome://inspect/#remote-debugging hint when DevToolsActivePort is missing"

printf '9222\n/devtools/browser/fake-guid\n' > "$CHROME_UD/DevToolsActivePort"
cfg_rd_on=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" config)
assert_true 'jq -e '\''.remote_debugging.available == true and (.remote_debugging.cdp_url | startswith("remote-debugging://chrome-beta?userDataDir="))'\'' <<<"$cfg_rd_on" >/dev/null 2>&1' \
  "config reports remote_debugging.available=true and encoded custom userDataDir cdp_url"

prot_all_err=""
prot_all_err=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" tabs 2>&1 || true)
assert_true '[[ "$prot_all_err" == *"refusing all-tabs CDP attach"* && "$prot_all_err" == *"--allow-all-profiles"* ]]' \
  "all-tabs mode blocks by default when protected_profiles are configured"

assert_true '! "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" run Work --all-tabs --allow-all-profiles tab-list >/dev/null 2>&1' \
  "combining a profile name with --all-tabs is rejected"

assert_true '! "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" attach @all --tab=0 --allow-all-profiles --close-on-stop >/dev/null 2>&1' \
  "--close-on-stop is rejected in all-tabs mode"

no_tab_err=""
no_tab_err=$("${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" run @all --allow-all-profiles snapshot 2>&1 || true)
assert_true '[[ "$no_tab_err" == *"--tab"* && "$no_tab_err" == *"--tab-match"* ]]' \
  "all-tabs Playwright commands refuse raw full-browser attach without --tab or --tab-match"

: > "$LOG"
: > "$BROKER_LOG"
tabs_out=$("${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-all-1" \
  PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  bash "$PW_CHROME_SCRIPT" tabs --allow-all-profiles --match=Home)
assert_true '[[ "$tabs_out" == *"T0001ABC"* && ! -s "$LOG" ]] && grep -q "^tabs .*--match=Home" "$BROKER_LOG"' \
  "pw-chrome tabs queries zero-freeze broker directly without invoking playwright-cli"

: > "$LOG"
: > "$BROKER_LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  bash "$PW_CHROME_SCRIPT" tab-focus T0001ABC --allow-all-profiles >/dev/null
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  bash "$PW_CHROME_SCRIPT" tab-close T0001ABC --allow-all-profiles >/dev/null
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  bash "$PW_CHROME_SCRIPT" tab-new https://new.test --allow-all-profiles >/dev/null
assert_true '[[ ! -s "$LOG" ]] && grep -q "^focus .*T0001ABC" "$BROKER_LOG" && grep -q "^close .*T0001ABC" "$BROKER_LOG" && grep -q "^new .*https://new.test" "$BROKER_LOG"' \
  "tab-focus, tab-close, and tab-new execute directly via broker with zero Playwright attach"

: > "$LOG"
: > "$BROKER_LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  bash "$PW_CHROME_SCRIPT" run @all --tab=T0001ABC --cdp-url="http://127.0.0.1:9222" --allow-all-profiles --session=cdp-custom snapshot >/dev/null 2>"$TMP_DIR/all.err"
cdp_custom_calls=$(cat "$LOG")
assert_true '[[ "$cdp_custom_calls" == *"ARGS=attach --cdp=ws://127.0.0.1:45555/cdp/faketok/T0001ABCDEF --session=cdp-custom "* && "$cdp_custom_calls" == *"|DIR=|UD=|BG=|TOK=|OUT=${TMP_DIR}/cache/pw-chrome|INIT=|RESUME="* && "$cdp_custom_calls" == *"ARGS=-s=cdp-custom snapshot|"* && "$(cat "$TMP_DIR/all.err")" == *"tabs will NOT be auto-closed"* ]] && grep -q "^proxy-url .*--cdp-url=http://127.0.0.1:9222.*--tab=T0001ABC" "$BROKER_LOG"' \
  "run @all --tab attaches Playwright via single-tab filtered broker proxy URL with clean env"

ep_all_json=$("${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-all-ep" \
  PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
  PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  PW_TEST_SERVERS_JSON='{"title":"ep-all","endpoint":"/tmp/fake-cdp.sock","playwrightLib":"/tmp/fake-pw-lib"}' \
  bash "$PW_CHROME_SCRIPT" endpoint @all --tab-match=Home --allow-all-profiles --session=ep-all --json 2>/dev/null)
assert_true 'jq -e '\''.session == "ep-all" and .mode == "all-tabs" and .profile_name == "@all" and .endpoint == "/tmp/fake-cdp.sock" and .target.shortId == "T0001ABC" and (.cdp_url | startswith("ws://127.0.0.1:"))'\'' <<<"$ep_all_json" >/dev/null 2>&1' \
  "endpoint @all --tab-match --json exposes mode=all-tabs, target metadata, and broker proxy URL"

# 12. Safety invariant: all-tabs sessions NEVER close browser tabs on detach, stop-hook, or cleanup --all --close-tabs.
assert_true '! "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" detach @all --session=ep-all --close-tabs >/dev/null 2>&1' \
  "detach @all --close-tabs is refused"

assert_true '! "${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" bash "$PW_CHROME_SCRIPT" detach --session=ep-all --close-tabs >/dev/null 2>&1' \
  "detach --session=<all-tabs-session> --close-tabs is also refused via recorded session mode"

: > "$LOG"
: > "$BROKER_LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"ep-all","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" detach @all >/dev/null
all_detach_calls=$(cat "$LOG")
assert_true '[[ "$all_detach_calls" == *"ARGS=-s=ep-all detach|"* && "$all_detach_calls" != *"--close-tabs"* && "$all_detach_calls" != *"run-code"* ]] && grep -q "^stop " "$BROKER_LOG"' \
  "detach @all detaches open all-tabs proxy sessions cleanly (no --close-tabs) and stops broker"

(
  cd "$WORK_A"
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-mix-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    PW_CHROME_BROKER_SCRIPT="$FAKE_BROKER" PW_TEST_BROKER_LOG="$BROKER_LOG" \
    bash "$PW_CHROME_SCRIPT" attach @all --tab=0 --allow-all-profiles --session=mix-all >/dev/null 2>/dev/null
  "${CLEAN_ENV[@]}" ANTIGRAVITY_CONVERSATION_ID="conv-mix-1" \
    PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
    PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_TOKENS_FILE="$TOKENS" \
    PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" XDG_CACHE_HOME="$TMP_DIR/cache" \
    bash "$PW_CHROME_SCRIPT" attach Work --session=mix-sess >/dev/null 2>/dev/null
)
: > "$LOG"
"${CLEAN_ENV[@]}" PW_CHROME_USER_DATA_DIR="$CHROME_UD" PW_CHROME_CONFIG_FILE="$CFG" \
  PW_CHROME_LOCAL_CONFIG_FILE="$LOCAL_CFG" PW_CHROME_BIN="$FAKE_BIN/playwright-cli" PW_TEST_LOG="$LOG" \
  PW_TEST_OPEN_SESSIONS='{"name":"mix-all","status":"open"},{"name":"mix-sess","status":"open"}' \
  bash "$PW_CHROME_SCRIPT" cleanup --conversation conv-mix-1 --close-tabs >/dev/null 2>/dev/null
mix_cleanup_calls=$(cat "$LOG")
assert_true '[[ "$mix_cleanup_calls" == *"ARGS=-s=mix-sess detach --close-tabs|"* && "$mix_cleanup_calls" == *"ARGS=-s=mix-all detach|"* && "$mix_cleanup_calls" != *"ARGS=-s=mix-all detach --close-tabs"* && "$mix_cleanup_calls" != *"ARGS=-s=mix-all run-code"* ]]' \
  "cleanup --close-tabs closes temp session tabs but NEVER closes all-tabs CDP tabs"

echo "=== pw_chrome_test.sh Results: $PASS passed, $FAIL failed ==="
(( FAIL == 0 ))
