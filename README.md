# pw-chrome (v3)

Zero-dependency pure Node.js CLI, Agent Skill, and built-in MV3 Chrome extension (**PW Browser Bridge**) for driving real logged-in Chrome / Edge profiles via Chrome Native Messaging and `@playwright/cli`.

## Highlights

- **Zero `tokens.env`, zero confirmation popups**: communicates strictly over Chrome Native Messaging (`stdin`/`stdout` local pipe, no listening auth ports, no `connect.html` flash, no remote servers).
- **Per-profile hard isolation + zero-config auto-binding**: install **PW Browser Bridge** only in the profiles you want to automate; storage WAL probing automatically identifies each profile even when multiple profiles run simultaneously.
- **On-demand profile auto-launch**: if an installed profile's Chrome window is closed, `pw-chrome` launches it automatically and waits for its bridge to connect (`--no-launch` to disable).
- **Instant existing-tab control (0 tabs woken)**: list, focus, close, or silently attach Playwright to a **single** existing tab (`--tab <id|idx>` / `--tab-match <substr>`) via a loopback token-authenticated single-tab CDP proxy. Existing user tabs are **never** auto-closed.
- **Tab Group session sandboxing (0 grey orphans)**: temporary sessions (`--session <slug>`) run inside a colored Chrome Tab Group; `detach`, idle timeout, and agent `Stop` Hooks close all session tabs (including `tab-new` and `window.open` child tabs), while `--keep-open` / `--foreground` preserves them and turns the group grey.

> Only requires **Node.js 18+** and **`@playwright/cli`** (zero npm dependencies, no Python, no `jq`).  
> Legacy v2 (Microsoft Playwright Extension + `@all` remote-debugging CDP broker) is preserved on git tag `v2.0.0`.

## Installation

Install the skill globally:

```bash
npx skills add mingmxren/pw-chrome --global
```

Install the optional `~/.local/bin/pw-chrome` launcher and register the local Native Messaging host:

```bash
node ~/.agents/skills/pw-chrome/scripts/pw-chrome.mjs install
npm install -g @playwright/cli@latest
pw-chrome bridge install
```

Then install **PW Browser Bridge** once in each target Chrome profile (maintained separately in top-level [`extension/`](extension/), not bundled inside the skill):
- **Chrome Web Store** (recommended once published): `https://chromewebstore.google.com/detail/pnodennfpmfbcaehhnahdhaclfbpngpi`
- **GitHub Releases / Unpacked**: download from <https://github.com/mingmxren/pw-chrome/releases> (or clone this repo's `extension/` directory) and load via `chrome://extensions` -> Developer mode -> **Load unpacked**.

## Quick Start

```bash
# 1. Check readiness & profiles
pw-chrome doctor
pw-chrome profiles
pw-chrome configure --default-profile Work --protect Default --write

# 2. Inspect and control existing tabs in a profile (0 tabs attached until --tab)
pw-chrome tabs Work
pw-chrome run Work --tab-match='GitHub' eval 'document.title'
pw-chrome detach Work --session=bridge-tab-work-<tabId>

# 3. Run an isolated temporary Tab Group session (auto-cleaned on detach / stop-hook)
pw-chrome run Work --session=order-check goto 'https://example.com'
pw-chrome run Work --session=order-check snapshot
pw-chrome detach Work --session=order-check --close-tabs
```

## Repository Layout

```text
extension/              # Companion MV3 Chrome extension ("PW Browser Bridge", not bundled in skill)
  manifest.json         # Minimal MV3 manifest (no <all_urls>)
  background.js         # Native Messaging client + tabs/tabGroups/debugger relay
  popup.html            # Light/Dark status, setup guide, Pause & per-tab Detach controls
  popup.js
  icons/                # 16/32/48/128 PNG icons (icon-128 complies with CWS 96x96 + 16px pad)
skills/pw-chrome/       # Lightweight Agent Skill installed via `npx skills add` (zero binaries)
  SKILL.md
  references/
    setup.md
  scripts/
    pw-chrome.mjs       # Unified v3 Bridge-only CLI (auto-launch, tabs, run, endpoint, detach, stop-hook)
    native-host.mjs     # Chrome Native Messaging stdio host & per-profile single-tab CDP proxy
    lib/
      ipc.mjs           # Zero-dependency RFC 6455 WebSocket, Unix socket HTTP RPC, tab filtering
scripts/
  pack-cws.mjs          # Automated Chrome Web Store preflight validator & key-stripped ZIP packager
tests/pw-chrome/
  pw_chrome_test.mjs
  pw_native_bridge_test.mjs
PRIVACY.md              # Chrome Web Store privacy policy (100% local-only processing)
docs/cws-submission.md  # Chrome Web Store listing & review submission guide
```

## Development & Verification

```bash
make check      # Syntax lint + unit/integration tests + CWS preflight check
make pack-cws   # Build dist/pw-browser-bridge-cws-v<version>.zip for Chrome Web Store
```
