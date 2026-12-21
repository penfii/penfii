# The whole CI on this machine. server/ and client/ have their own Makefiles for the checks while working.
.DEFAULT_GOAL := help
REF ?= HEAD

.PHONY: help ci ci-status notices

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/:.*## /: /'

ci: ## Every job of .github/workflows/ci.yml on a clean clone of REF (default HEAD), with a record of the result
	scripts/ci/local.sh $(REF)

ci-status: ## Pass only when REF (default HEAD) has a passing local CI record for exactly its tree
	scripts/ci/local.sh --status $(REF)

notices: ## Regenerate server/THIRD-PARTY-NOTICES.md and client/THIRD-PARTY-NOTICES.md after Cargo.lock or package-lock.json changed
	$(MAKE) -C server notices
	$(MAKE) -C client notices
