# pw-chrome (v3)

Zero-dependency pure Node.js CLI, Agent Skill, and companion MV3 Chrome extension (**PW Browser Bridge**) for driving real logged-in Chrome / Edge profiles via Chrome Native Messaging and `@playwright/cli`.

## Highlights

- **Zero `tokens.env`, zero confirmation popups, zero Agent Hooks**: communicates strictly over Chrome Native Messaging (`stdin`/`stdout` local pipe, no listening auth ports, no `connect.html` flash, no remote servers, and no intrusive edits to agent hook configs).
- **Per-profile hard isolation + zero-config auto-binding**: install **PW Browser Bridge** only in the profiles you want to automate; storage WAL probing automatically identifies each profile even when multiple profiles run simultaneously.
- **On-demand profile auto-launch**: if an installed profile's Chrome window is closed, `pw-chrome` launches it automatically and waits for its bridge to connect (`--no-launch` to disable).
- **Instant existing-tab control (0 tabs woken)**: list, focus, close, or silently attach Playwright to a **single** existing tab (`--tab <id|idx>` / `--tab-match <substr>`) via a loopback token-authenticated single-tab CDP proxy (browser-level `Target.attachToBrowserTarget` / `context.newCDPSession()` is intentionally blocked to enforce per-session target isolation). Existing user tabs are **never** auto-closed.
- **Extension-managed TTL lifecycle & provenance popup**: temporary sessions (`--session <slug>`) run inside a colored Chrome Tab Group with MV3 `chrome.alarms` auto-expiry (default **15m** idle auto-close for `Temp Group`, **30m** idle auto-detach for `Keep Open` / `Existing Tab`). The extension popup shows which Agent, workspace, conversation ID, and optional `--label` owns each session, alongside a live countdown and one-click **Focus**, **Keep**, **+15m**, **Detach**, and **Close Group** controls.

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
pw-chrome run Work --tab-match='GitHub' --label='PR check' eval 'document.title'
pw-chrome detach Work --session=bridge-tab-work-<tabId>

# 3. Run an isolated temporary Tab Group session (auto-cleaned on detach or 15m idle TTL)
pw-chrome run Work --session=order-check --label='Order regression' goto 'https://example.com'
pw-chrome run Work --session=order-check snapshot
pw-chrome sessions
pw-chrome detach Work --session=order-check --close-tabs
```

## Repository Layout

```text
extension/              # Companion MV3 Chrome extension ("PW Browser Bridge", not bundled in skill)
  manifest.json         # Minimal MV3 manifest (no <all_urls>)
  background.js         # Native Messaging client + tabs/tabGroups/debugger relay + chrome.alarms TTL sweep
  popup.html            # Light/Dark session cards with provenance, live countdowns, Keep/+15m/Detach/Close
  popup.js
  icons/                # 16/32/48/128 PNG icons (icon-128 complies with CWS 96x96 + 16px pad)
skills/pw-chrome/       # Lightweight Agent Skill installed via `npx skills add` (zero binaries)
  SKILL.md
  references/
    setup.md
  scripts/
    pw-chrome.mjs       # Unified v3 Bridge-only CLI (auto-launch, tabs, sessions, run, endpoint, detach, cleanup)
    native-host.mjs     # Chrome Native Messaging stdio host & per-profile single-tab CDP proxy
    lib/
      browsers.mjs      # Browser channel registry, atomic file writes, path/table utilities
      ipc.mjs           # Zero-dependency RFC 6455 WebSocket, ChunkBuffer, Unix HTTP RPC, URL & tab helpers
      session.mjs       # Shared session mode, color, and naming invariants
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
