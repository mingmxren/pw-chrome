.PHONY: check lint test pack-cws

check: lint test

lint:
	@node --check skills/pw-chrome/scripts/lib/ipc.mjs
	@node --check skills/pw-chrome/scripts/lib/session.mjs
	@node --check skills/pw-chrome/scripts/lib/browsers.mjs
	@node --check skills/pw-chrome/scripts/native-host.mjs
	@node --check skills/pw-chrome/scripts/pw-chrome.mjs
	@node --check extension/background.js
	@node --check extension/popup.js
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
