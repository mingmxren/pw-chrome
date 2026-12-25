# Privacy Policy — PW Browser Bridge

**Last updated:** December 25, 2026

**PW Browser Bridge** is an open-source local developer extension designed to connect a Google Chrome™ browser profile to the user's own locally installed `pw-chrome` CLI via Chrome Native Messaging.

## Data Collection & Transmission

- **Zero remote data collection:** PW Browser Bridge does **not** collect, store, log, or transmit any user data, browsing history, page content, cookies, credentials, or telemetry to any remote server or third party.
- **100% local-only communication:** The extension communicates exclusively with the user's locally registered Native Messaging host (`io.mingmxren.pw_chrome`) over Chrome's standard local `stdin`/`stdout` pipe on the same machine. It makes zero outbound network requests (`fetch`, `XMLHttpRequest`, or external WebSockets).
- **Local storage usage:** The extension uses `chrome.storage.local` solely to store a random local instance ID, a profile-matching nonce, and the user's Pause preference. It uses in-memory `chrome.storage.session` (cleared when the browser closes) solely to track temporary Tab Groups, caller provenance displayed in the popup (agent name, workspace basename, session ID, optional local task label), and idle expiry timestamps for the current browser session.

## Permissions & Control

- Tab metadata (`tabs`, `tabGroups`), idle expiry timers (`alarms`), and Chrome DevTools Protocol access (`debugger`) are used exclusively when invoked by the user's local CLI workflow.
- Chrome displays its built-in debugging banner whenever a tab is attached, and the extension popup allows the user to see which local session or agent controls each tab, view live expiry countdowns, promote temporary groups to **Keep Open**, extend timers (**+15m**), focus tabs, detach individually or all at once, close temporary groups, or pause the bridge at any time.

## Chrome Web Store User Data Policy Compliance

PW Browser Bridge's use of information received from Google APIs and Chrome extension APIs adheres strictly to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq/), including the **Limited Use** requirements. Because all processing occurs strictly locally on the user's device, no user data is sold, shared, used for advertising, or read by any third party.

## Open Source & Contact

Full source code is publicly auditable at: <https://github.com/mingmxren/pw-chrome>

For privacy questions or security reports, please open an issue at: <https://github.com/mingmxren/pw-chrome/issues>
