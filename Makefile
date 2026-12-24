.PHONY: check lint test

check: lint test

lint:
	@bash -n skills/pw-chrome/scripts/pw-chrome
	@bash -n tests/pw-chrome/run.sh
	@bash -n tests/pw-chrome/pw_chrome_test.sh
	@if command -v shellcheck >/dev/null 2>&1; then \
		shellcheck skills/pw-chrome/scripts/pw-chrome; \
	fi
	@python3 -m py_compile skills/pw-chrome/scripts/pw-chrome-setup.py tests/pw-chrome/test_setup.py
	@if command -v node >/dev/null 2>&1; then \
		node --check skills/pw-chrome/scripts/pw-helper.mjs; \
		node --check skills/pw-chrome/scripts/pw-cdp-broker.mjs; \
	fi
	@if command -v jq >/dev/null 2>&1; then \
		jq empty evals/pw-chrome/evals.json; \
	fi

test:
	@bash tests/pw-chrome/run.sh
