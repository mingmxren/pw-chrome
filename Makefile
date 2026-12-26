.PHONY: check lint test pack-cws

check: lint test

lint:
	@node --check skills/pw-chrome/scripts/lib/ipc.mjs
	@node --check skills/pw-chrome/scripts/lib/session.mjs
	@node --check skills/pw-chrome/scripts/lib/browsers.mjs
	@node --check skills/pw-chrome/scripts/lib/cdp-policy.mjs
	@node --check skills/pw-chrome/scripts/lib/telemetry.mjs
	@node --check skills/pw-chrome/scripts/lib/download-stager.mjs
	@node --check skills/pw-chrome/scripts/lib/cdp-proxy.mjs
	@node --check skills/pw-chrome/scripts/lib/bridge-server.mjs
	@node --check skills/pw-chrome/scripts/lib/cdp-tools.mjs
	@node --check skills/pw-chrome/scripts/lib/mcp-server.mjs
	@node --check skills/pw-chrome/scripts/native-host.mjs
	@node --check skills/pw-chrome/scripts/pw-chrome.mjs
	@node --check extension/background.js
	@node --check extension/popup.js
	@node --check extension/lib/constants.js
	@node --check extension/lib/chunk-reassembler.js
	@node --check extension/lib/session-store.js
	@node --check extension/lib/debugger-manager.js
	@node --check extension/lib/tab-closer.js
	@node --check extension/lib/focus-guard.js
	@node --check extension/lib/runtime.js
	@node --check scripts/pack-cws.mjs
	@node --check tests/pw-chrome/pw_native_bridge_test.mjs
	@node --check tests/pw-chrome/pw_chrome_test.mjs
	@node --check tests/pw-chrome/pw_real_pipe_integration_test.mjs
	@node -e 'JSON.parse(require("node:fs").readFileSync("extension/manifest.json","utf8"))'
	@node -e 'JSON.parse(require("node:fs").readFileSync("evals/pw-chrome/evals.json","utf8"))'

test:
	@node tests/pw-chrome/pw_chrome_test.mjs
	@node tests/pw-chrome/pw_native_bridge_test.mjs
	@node tests/pw-chrome/pw_real_pipe_integration_test.mjs

pack-cws:
	@node scripts/pack-cws.mjs
