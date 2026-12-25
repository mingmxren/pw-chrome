# pw-chrome

Zero-dependency pure Node.js CLI and Agent Skill for driving local Chrome / Edge via `@playwright/cli`, supporting three complementary drivers:

1. **Native Messaging Bridge (recommended, built-in MV3 extension)** — Minimal auditable MV3 extension ([extension/](skills/pw-chrome/extension/)) communicating over Chrome Native Messaging (`stdin`/`stdout`, no listening auth port, no `tokens.env`, no `connect.html` flash):
   - Per-profile hard isolation with **zero confirmation popups** across browser restarts and unattended SSH runs.
   - Instant `pw-chrome tabs <profile>` listing & silent single-tab existing-tab attach (`pw-chrome run <profile> --tab=<id> ...`) without waking sleeping tabs or auto-closing user tabs.
   - Colored Tab Group sandboxing with automatic temp-tab cleanup on disconnect / `stop-hook` (including `window.open` child tabs).
2. **Playwright Extension (Chrome Web Store fallback)** — Official Microsoft Playwright Extension per-profile Session Tab Group mode (`--driver=playwright-ext`, or automatic fallback when Native Bridge is offline).
3. **All-Tabs CDP mode (`@all`, zero extensions)** — Built-in zero-freeze local CDP broker ([cdp-broker.mjs](skills/pw-chrome/scripts/cdp-broker.mjs)) over Chrome remote debugging (`DevToolsActivePort` / `--cdp-url`):
   - Keeps **one** persistent browser-level CDP WebSocket alive (Chrome's confirmation dialog appears only once).
   - **Never** sends global `Target.setAutoAttach`, so `tabs` / `tab-focus` / `tab-close` / `tab-new` stay instant even with 500+ open tabs.
   - Exposes a single-tab filtered CDP proxy (`--tab <id|index>` / `--tab-match <substr>`) so Playwright attaches **only** to that one chosen tab and **never** auto-closes any user tab.

Only requires **Node.js 18+** and **`@playwright/cli`** (no Bash wrapper, no Python, no `jq`, no npm dependencies).

## Installation

Install the skill globally with the `skills` CLI:

```bash
npx skills add mingmxren/pw-chrome --global
```

Install the optional `~/.local/bin/pw-chrome` launcher:

```bash
node ~/.agents/skills/pw-chrome/scripts/pw-chrome.mjs install
```

## Quick Start

1. Check readiness and prerequisites:
   ```bash
   pw-chrome doctor
   npm install -g @playwright/cli@latest
   ```
2. **Option A (Recommended — Native Bridge, no tokens, full existing-tab + Tab Group support)**:
   ```bash
   pw-chrome bridge install
   # In target Chrome profile -> chrome://extensions -> Developer mode -> Load unpacked -> ~/.local/share/pw-chrome/extension
   pw-chrome bridge status
   pw-chrome tabs Work
   pw-chrome run Work --tab=<id> snapshot
   ```
   **Option B (Chrome Web Store fallback — Microsoft Playwright Extension)**: install [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm), generate `0600` `~/.config/playwright-chrome/tokens.env`, and paste tokens locally:
   ```bash
   pw-chrome init
   pw-chrome profiles
   ```
3. Set default & protected profiles:
   ```bash
   pw-chrome configure --default-profile Work --protect Default --write
   ```
4. Run Session Tab Group mode:
   ```bash
   pw-chrome run Work --session=order-check goto 'https://example.com'
   pw-chrome run Work --session=order-check snapshot
   pw-chrome detach Work --session=order-check --close-tabs
   ```
5. Run All-Tabs CDP mode (enable `chrome://inspect/#remote-debugging` first):
   ```bash
   pw-chrome tabs --allow-protected
   pw-chrome run @all --tab-match='GitHub' --allow-protected eval 'document.title'
   pw-chrome detach @all
   ```

## Repository Layout

```text
skills/pw-chrome/
  SKILL.md
  references/
    setup.md
  extension/
    manifest.json     # Minimal MV3 extension (no <all_urls>, deterministic ID via public key)
    background.js     # Native Messaging client + tabs/tabGroups/debugger relay
    popup.html        # Live status, open/attached tab stats, Pause/Detach controls
    popup.js
    icons/            # 16/32/48/128 PNG toolbar & store icons
  scripts/
    pw-chrome.mjs     # Unified CLI (bridge, profiles, init, configure, doctor, install, run, tabs, detach, stop-hook)
    native-host.mjs   # Chrome Native Messaging stdio host & per-profile single-tab CDP proxy
    cdp-broker.mjs    # Zero-freeze browser-level CDP broker & single-tab filtered proxy
tests/pw-chrome/
  pw_chrome_test.mjs
  pw_cdp_broker_test.mjs
  pw_native_bridge_test.mjs
evals/pw-chrome/
  evals.json
```

## Development & Verification

```bash
make check
```
