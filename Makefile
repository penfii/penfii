# The whole CI on this machine. server/ and client/ have their own Makefiles for the checks while working.
.DEFAULT_GOAL := help
REF ?= HEAD

.PHONY: help ci ci-status e2e-release e2e-status notices perf-soak

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/:.*## /: /'

PROFILE ?= L

perf-soak: ## Long mixed load and fault test on a disposable stack (PROFILE=S|M|L, see docs/development.md)
	python3 -I scripts/perf/soak.py --profile $(PROFILE)

ci: ## Every job of .github/workflows/ci.yml on a clean clone of REF (default HEAD), with a record of the result
	scripts/ci/local.sh $(REF)

ci-status: ## Pass only when REF (default HEAD) has a passing local CI record for exactly its tree
	scripts/ci/local.sh --status $(REF)

e2e-release: ## Release E2E: Chromium, Firefox and WebKit, 2 shards each, on the committed HEAD, with a record
	python3 -I scripts/ci/e2e_release.py run

e2e-status: ## Pass only when REF (default HEAD) has passing release E2E records for every engine and shard
	python3 -I scripts/ci/e2e_release.py status $(REF)

notices: ## Regenerate server/THIRD-PARTY-NOTICES.md and client/THIRD-PARTY-NOTICES.md after Cargo.lock or package-lock.json changed
	$(MAKE) -C server notices
	$(MAKE) -C client notices
