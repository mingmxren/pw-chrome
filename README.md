# pw-chrome

Multi-profile Chrome / Edge automation skill and CLI wrapper powered by `@playwright/cli`, supporting two complementary control modes:

1. **Session Tab Group mode (default)** — Playwright Extension per-profile isolation (`pw-chrome run <profile> --session=<slug> ...`), with `--resume` grey-group reattachment and `--interactive` tab picking.
2. **All-Tabs CDP mode (`@all` / `--all-tabs`)** — zero-dependency local CDP broker (`scripts/pw-cdp-broker.mjs`) over Chrome remote debugging (`DevToolsActivePort` / `--cdp-url`) to list, search, focus, open, close, or attach Playwright to **a single chosen existing tab** without ever sending global `Target.setAutoAttach` (stays instant even with 500+ open tabs, never wakes sleeping tabs, and never auto-closes user tabs).

Designed for coding agents (Antigravity, Claude Code, Codex) and developers who need to drive authenticated local browser sessions safely:

- **Strong profile isolation (Session mode)**: injects both `--profile-directory` and each profile's dedicated `PLAYWRIGHT_MCP_EXTENSION_TOKEN`.
- **Browser-wide tab management (All-Tabs mode)**: directly list, search, select, probe, or close specific existing Chrome tabs across windows via `chrome://inspect/#remote-debugging` (`DevToolsActivePort`) or `--cdp-url`, without auto-closing tabs on detach/stop.
- **Concurrent multi-session support**: run multiple isolated tab groups on the same profile with custom `--session=<slug>` titles and colors, or resume an existing grey group with `--resume`.
- **Background-first & popup-safe**: defaults to silent background attach, suppresses `beforeunload` dialogs on controlled tabs, and reclaims child popups on detach.
- **Protected profile guardrails**: blocks personal profiles (e.g. `Default`) in Session mode unless `--allow-personal` is passed, and blocks All-Tabs CDP mode while `protected_profiles` are configured unless `--allow-all-profiles` (or `allow_all_tabs: true`) is explicitly set.
- **Multi-runtime Stop hook**: cleans up temporary Session tabs at turn end (`--runtime auto|antigravity|claude|codex|generic`) while preserving `--handoff`, `--foreground`/`--keep-open`, and All-Tabs CDP sessions.
- **Fast direct Playwright pipe**: zero-dependency `pw-helper.mjs` connects directly via `pw-chrome endpoint` (~1ms/op) with `listTabs()`/`findTabs()`, background-safe click/scroll, popup capture, DOM probing, and checkpointed step runners.

## Installation

Install the skill globally with the `skills` CLI:

```bash
npx skills add mingmxren/pw-chrome --global
```

Optionally install the `~/.local/bin/pw-chrome` launcher (works even when a skill installer strips executable bits):

```bash
python3 ~/.agents/skills/pw-chrome/scripts/pw-chrome-setup.py install
```

## Quick Setup

1. Run read-only diagnostics:
   ```bash
   python3 ~/.agents/skills/pw-chrome/scripts/pw-chrome-setup.py doctor
   ```
2. Install prerequisites if missing: `jq`, Node.js 18+, and `@playwright/cli`:
   ```bash
   npm install -g @playwright/cli@latest
   ```
3. Create dedicated Chrome profiles (keep your personal `Default` profile isolated) and install the [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm) in target automation profiles.
4. Generate `~/.config/playwright-chrome/tokens.env` (`0600`) and paste each profile's extension token locally:
   ```bash
   pw-chrome init
   pw-chrome profiles
   ```
5. Configure default and protected profiles in `~/.config/playwright-chrome/config.local.json`:
   ```bash
   python3 ~/.agents/skills/pw-chrome/scripts/pw-chrome-setup.py configure \
     --default-profile Work \
     --protect Default
   ```

For full onboarding, multi-profile recommendations, Stop hook setup, and `pw-helper.mjs` APIs, see:

- `skills/pw-chrome/SKILL.md`
- `skills/pw-chrome/references/setup.md`
- `skills/pw-chrome/references/automation-guide.md`

## Repository Layout

```text
skills/pw-chrome/
  SKILL.md
  references/
    setup.md
    automation-guide.md
  scripts/
    pw-chrome
    pw-chrome-setup.py
    pw-cdp-broker.mjs
    pw-helper.mjs
tests/pw-chrome/
  run.sh
  pw_chrome_test.sh
  pw_cdp_broker_test.mjs
  pw_helper_test.mjs
  test_setup.py
evals/pw-chrome/
  evals.json
```

## Development & Verification

```bash
make check
```
