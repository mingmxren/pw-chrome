# Chrome Web Store Submission Guide (`PW Browser Bridge`)

This document contains the build steps and ready-to-paste Developer Dashboard metadata for publishing `extension/` to the Chrome Web Store while keeping the CLI & skill named `pw-chrome`.

## 1. Build the CWS Upload Package

```bash
make pack-cws
# Output: dist/pw-browser-bridge-cws-v<version>.zip
```

`scripts/pack-cws.mjs` automatically:
- Strips the local development `"key"` from `manifest.json` (required on first CWS upload so Google generates the official store signing key & ID).
- Verifies MV3 compliance: no `"Chrome"` trademark in `manifest.name`, `minimum_chrome_version`, `homepage_url`, zero `host_permissions`, zero `.innerHTML` / `eval` / remote JS, and `icon-128.png` artwork padding (`96×96` + `16px` transparent margin).
- Keeps source JS unminified and readable for human reviewers.

## 2. Store Listing Copy

- **Extension name:** `PW Browser Bridge`
- **Summary (≤ 132 chars):**
  `Local Native Messaging DevTools bridge connecting your browser profile to the pw-chrome CLI (for Google Chrome™).`
- **Category:** Developer Tools
- **Homepage URL:** `https://github.com/mingmxren/pw-chrome`
- **Privacy Policy URL:** `https://github.com/mingmxren/pw-chrome/blob/main/PRIVACY.md`

## 3. Privacy Practices Tab (Ready to Paste)

- **Single purpose description:**
  > Connects the current Chrome profile to the user's locally installed `pw-chrome` developer CLI via Chrome Native Messaging, enabling per-profile tab inspection, Tab Group session isolation, and on-demand single-tab Chrome DevTools Protocol (CDP) automation.

- **Permission justifications:**
  - **`nativeMessaging`**: Required to open a local `stdin`/`stdout` Native Messaging pipe to the user's locally installed `io.mingmxren.pw_chrome` CLI host without opening public ports or requiring `--remote-debugging-port`.
  - **`debugger`**: Required to attach Chrome DevTools Protocol (CDP) on demand to a single user-selected or session-created tab so local Playwright automation can inspect and interact with that tab, while leaving all other tabs unattached.
  - **`tabs`**: Required to list open tabs in the active profile, focus/open/close tabs requested by the local CLI, and inherit ownership of popup child tabs spawned inside temporary automation sessions.
  - **`tabGroups`**: Required to organize temporary automation tabs into a dedicated colored Tab Group (and turn kept-open groups grey upon detach) so automated tabs stay visually separated from the user's own tabs.
  - **`storage`**: Required to persist a random local instance UUID, profile-identification probe nonce, and user Pause preference in `chrome.storage.local`, plus transient session tab ownership, local caller metadata, and expiry timestamps in in-memory `chrome.storage.session`.
  - **`alarms`**: Required to wake the MV3 Service Worker when a session's idle expiry timer elapses so temporary automation tabs are automatically detached and closed (and kept-open/existing tabs are automatically detached without closing) even after the Service Worker suspends or if the local CLI disconnects unexpectedly.
  - **`downloads` (optional permission)**: Strictly opt-in via an explicit user click ("Enable") in the extension popup. Used only on the local machine to correlate exact file paths for CLI-triggered downloads and support cancelling them without scanning `~/Downloads`. No download metadata ever leaves the user's device.

- **Remote code certification:** `No, I am not using Remote code`
- **Data usage disclosures:** Check **Does not collect or use user data** (zero remote transmission, zero analytics, strictly local stdio bridge on the user's own machine) and certify Limited Use compliance.

## 4. Reviewer Test Instructions (Paste into "Testing Instructions")

```text
This extension is the companion Chrome bridge for the open-source local CLI `pw-chrome`
(https://github.com/mingmxren/pw-chrome).

1. Without the companion CLI installed:
   - Click the "PW Browser Bridge" toolbar icon.
   - Verify the popup displays "Setup" status with clear setup instructions,
     a copyable `pw-chrome bridge install` command, and a "Reconnect" button (no crash/error loop).

2. Testing live Native Messaging + single-tab DevTools attachment (macOS / Linux / Windows with Node.js >= 20):
   - Clone https://github.com/mingmxren/pw-chrome
   - Register the local Native Messaging host (already whitelists CWS ID `pnodennfpmfbcaehhnahdhaclfbpngpi`):
       node skills/pw-chrome/scripts/pw-chrome.mjs bridge install
   - Click the "PW Browser Bridge" toolbar icon -> click "Reconnect".
   - Status changes to "Connected" and shows the current profile's open tab count.
   - List tabs from terminal (0 tabs attached):
       node skills/pw-chrome/scripts/pw-chrome.mjs tabs <ProfileName>
   - Open a temporary controlled tab (requires `@playwright/cli` installed via `npm i -g @playwright/cli`):
       node skills/pw-chrome/scripts/pw-chrome.mjs run <ProfileName> --session=review-test --label="Review smoke" goto https://example.com
   - Verify Chrome displays its native debugging banner, the extension icon shows a blue dot on that tab,
     and clicking the popup displays the session card with mode badge, caller provenance, live expiry countdown,
     and working "Keep", "+15m", "Detach", "Close Group", and "Detach All" controls.
```

> **Tip:** Attach a 60–90 second unlisted screen recording demonstrating Steps 1 & 2 to accelerate manual review of `debugger` + `nativeMessaging`.

## 5. Chrome Web Store Extension ID & Updates

1. Upload `dist/pw-browser-bridge-cws-v<version>.zip` in the Chrome Web Store Developer Dashboard (Package -> Upload new package).
2. The official Chrome Web Store Extension ID (`pnodennfpmfbcaehhnahdhaclfbpngpi`) is already registered in `BRIDGE_CWS_EXT_ID` inside `skills/pw-chrome/scripts/lib/bridge-server.mjs`, so `pw-chrome bridge install` automatically authorizes both the Chrome Web Store ID and the unpacked dev ID in `allowed_origins`.
3. For future CWS updates, bump `version` in `extension/manifest.json` (and footer version in `extension/popup.html`), update `PRIVACY.md` if any permissions change, and run `make pack-cws` (stripping `"key"` works for both initial upload and updates on CWS).
