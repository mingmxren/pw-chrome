# pw-chrome

Zero-dependency pure Node.js CLI and Agent Skill for driving local Chrome / Edge via `@playwright/cli`, supporting two orthogonal modes:

1. **Session Tab Group mode (default)** — Playwright Extension per-profile isolation (`pw-chrome run <profile> --session=<slug> ...`), with protected-profile guardrails, `--resume` grey-group reattachment, `--interactive` tab picker, and automatic turn-end cleanup.
2. **All-Tabs CDP mode (`@all`)** — Built-in zero-freeze local CDP broker ([cdp-broker.mjs](skills/pw-chrome/scripts/cdp-broker.mjs)) over Chrome remote debugging (`DevToolsActivePort` / `--cdp-url`):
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
2. Install the [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm) in dedicated Chrome profiles, generate `0600` `~/.config/playwright-chrome/tokens.env`, and paste tokens locally:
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
  scripts/
    pw-chrome.mjs     # Unified CLI (profiles, init, configure, doctor, install, run, tabs, detach, stop-hook)
    cdp-broker.mjs    # Zero-freeze CDP broker & single-tab filtered proxy
tests/pw-chrome/
  pw_chrome_test.mjs
  pw_cdp_broker_test.mjs
evals/pw-chrome/
  evals.json
```

## Development & Verification

```bash
make check
```
