.PHONY: check lint test pack-cws

check: lint test

lint:
	@node --check skills/pw-chrome/scripts/cdp-broker.mjs
	@node --check skills/pw-chrome/scripts/native-host.mjs
	@node --check skills/pw-chrome/scripts/pw-chrome.mjs
	@node --check skills/pw-chrome/extension/background.js
	@node --check skills/pw-chrome/extension/popup.js
	@node --check scripts/pack-cws.mjs
	@node --check tests/pw-chrome/pw_cdp_broker_test.mjs
	@node --check tests/pw-chrome/pw_native_bridge_test.mjs
	@node --check tests/pw-chrome/pw_chrome_test.mjs
	@node -e 'JSON.parse(require("node:fs").readFileSync("skills/pw-chrome/extension/manifest.json","utf8"))'
	@node -e 'JSON.parse(require("node:fs").readFileSync("evals/pw-chrome/evals.json","utf8"))'

test:
	@node tests/pw-chrome/pw_chrome_test.mjs
	@node tests/pw-chrome/pw_cdp_broker_test.mjs
	@node tests/pw-chrome/pw_native_bridge_test.mjs

pack-cws:
	@node scripts/pack-cws.mjs
