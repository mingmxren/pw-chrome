# pw-chrome

Multi-profile Chrome / Edge automation skill and CLI wrapper powered by `@playwright/cli` and the official Playwright Extension.

Designed for coding agents (Antigravity, Claude Code, Codex) and developers who need to drive authenticated local browser profiles safely:

- **Strong profile isolation**: injects both `--profile-directory` and each profile's dedicated `PLAYWRIGHT_MCP_EXTENSION_TOKEN`.
- **Concurrent multi-session support**: run multiple isolated tab groups on the same profile with custom `--session=<slug>` titles and colors.
- **Background-first & popup-safe**: defaults to silent background attach, suppresses `beforeunload` dialogs on controlled tabs, and reclaims child popups on detach.
- **Protected profile guardrails**: blocks personal profiles (e.g. `Default`) unless explicitly overridden with `--allow-personal`.
- **Multi-runtime Stop hook**: cleans up temporary tabs and debug banners at turn end (`--runtime auto|antigravity|claude|codex|generic`) while preserving `--handoff` and `--foreground`/`--keep-open` sessions.
- **Fast direct Playwright pipe**: zero-dependency `pw-helper.mjs` connects directly via `pw-chrome endpoint` (~1ms/op) with background-safe click/scroll, popup capture, DOM probing, and checkpointed step runners.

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
    pw-helper.mjs
tests/pw-chrome/
  run.sh
  pw_chrome_test.sh
  pw_helper_test.mjs
  test_setup.py
evals/pw-chrome/
  evals.json
```

## Development & Verification

```bash
make check
```
