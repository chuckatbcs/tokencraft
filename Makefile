.PHONY: help doctor check test test-wallet verify smoke release
CRAFT_INFRA ?= ../craft-service-infrastructure

help:
	@echo 'Local targets are doctor, check, test and verify. See AGENTS.md for smoke and release.'

doctor:
	@rustc --version
	@cargo --version
	@python3 --version
	@node --version
	@cargo metadata --locked --no-deps --format-version 1 >/dev/null

check: doctor
	python3 -B -m unittest discover -s scripts -p test_native_package.py
	python3 -B -m unittest discover -s scripts -p 'test_smoke_*.py'
	node --test deploy/cloudflare/gateway-startup.test.mjs deploy/cloudflare/gateway-runtime.test.mjs deploy/cloudflare/production-config.test.mjs deploy/cloudflare/production-profile.test.mjs deploy/cloudflare/production-release.test.mjs

test:
	cargo test --locked -p tokencraft -p db -p client_core -p provider_mapping -p payment_providers -p enums -p tokencraft_sdk

CRAFT_WALLET_ROOT ?= ../craft-wallet
test-wallet:
	@test -f "$(CRAFT_WALLET_ROOT)/scripts/reader-fixture.mjs"
	CRAFT_WALLET_ROOT="$$(cd "$(CRAFT_WALLET_ROOT)" && pwd)" cargo test --locked -p api_gateway --lib wallet_reader_contract -- --ignored

verify: check test
	python3 -B -m unittest discover -s deploy/monitoring
	node --check deploy/monitoring/web/console.js

smoke:
	@python3 -B "$(CRAFT_INFRA)/scripts/check_craft_release.py" --product tokencraft --json

release:
	@echo 'Follow docs/deployment.md and .github/workflows/cloudflare-production.yml.'
	@echo 'Use the verified image digest and matching source revision after Container smoke.'
