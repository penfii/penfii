# Quality gate for the client. `make check` is what to run before every commit: `npm ci`, then `npm run ci` (the same
# script CI's client-check job runs: licences, generated types, typecheck, lint, knip, tests, build, bundle budget) and
# `npm audit --omit=dev`, in the CI Node image on a clean copy of the working tree. `make ci` at the repository root runs
# every CI job on a clean clone of the last commit. A test can pass on a newer local Node and fail in CI, so `check` never uses the
# local Node. There is no formatter; ESLint holds only a few bug-class rules (eslint.config.js).

SHELL := bash
.SHELLFLAGS := -euo pipefail -c
.ONESHELL:
.DEFAULT_GOAL := help

NODE_IMAGE ?= node:22.24.0-bookworm-slim

.PHONY: help install typecheck lint knip test build budget licenses audit types contract notices e2e-seed e2e e2e-external quick check

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | sed -E 's/:.*## /\t/' | column -t -s $$'\t'

install: ## npm ci with the local Node
	npm ci --no-audit --no-fund

typecheck: ## tsc in every workspace (local Node)
	npm run typecheck

lint: ## ESLint: hooks, floating promises, TanStack Query rules (local Node)
	npm run lint

knip: ## Unused files, exports and dependencies, also code only tests use (local Node)
	npm run knip

test: ## vitest (local Node)
	npm test

build: ## Production build of the web app (local Node)
	npm run build

budget: ## Fail when the first-load JavaScript is over its size budget or holds a one-screen library (run after build)
	node scripts/check-bundle-size.mjs

licenses: ## Fail on a resolved npm package whose licence is outside the GPL-3.0-compatible set
	node scripts/check-licenses.mjs

audit: ## Known vulnerabilities in the packages that ship to the browser (needs the network)
	npm audit --omit=dev

types: ## Fail when packages/contracts/src/generated.ts is not what openapi.json produces (`npm run contract:types` rewrites it)
	npm run contract:types:check

contract: ## Fail when packages/contracts/openapi.json differs from the server's api/openapi.json (../server, or PENFII_OPENAPI)
	node scripts/sync-openapi.mjs --check

e2e-seed: ## Make the end-to-end test accounts in the running Compose stack (see docs/development.md)
	apps/e2e/seed.sh

e2e: ## Playwright in a disposable Compose stack (not part of make check)
	apps/e2e/run.sh

e2e-external: ## Playwright against the test stack explicitly set in E2E_BASE_URL
	apps/e2e/run.sh --external

notices: ## Regenerate THIRD-PARTY-NOTICES.md from package-lock.json
	node scripts/check-licenses.mjs --notices > THIRD-PARTY-NOTICES.md

quick: typecheck lint knip test licenses types ## Fast checks with the local Node (needs `make install` once)

# SOURCE=worktree (default) checks the tracked and untracked files as they are now, for use before a commit.
# SOURCE=head checks exactly the last commit (`git archive`), which is what CI will see: run it on the final commit, because
# a file added after the last worktree check (a stray config, a script) is in the commit but was never checked.
SOURCE ?= worktree

check: ## Final gate before a commit: CI Node image, clean copy, npm ci, typecheck, lint, knip, test, build, bundle budget (SOURCE=head: the last commit)
	WORK="$$(mktemp -d)"
	trap 'rm -rf "$$WORK"' EXIT
	TOP="$$(git rev-parse --show-toplevel)"
	# The client sits beside contracts/ as in the repository: the renderer's tests read the shared Markdown fixtures
	# (contracts/markdown-fixtures), which CI's full checkout has too.
	mkdir -p "$$WORK/client" "$$WORK/contracts"
	case "$(SOURCE)" in
	  worktree) git ls-files -co --exclude-standard -z | xargs -0 -I{} cp --parents {} "$$WORK/client" 2>/dev/null || true
	    (cd "$$TOP/contracts" && git ls-files -co --exclude-standard -z | xargs -0 -I{} cp --parents {} "$$WORK/contracts" 2>/dev/null || true)
	    echo "checking the working tree on $$(git rev-parse --short HEAD)" ;;
	  head) git -C "$$TOP" archive HEAD:client | tar -x -C "$$WORK/client"; git -C "$$TOP" archive HEAD:contracts | tar -x -C "$$WORK/contracts"; echo "checking the commit $$(git rev-parse --short HEAD)" ;;
	  *) echo "SOURCE must be worktree or head" >&2; exit 2 ;;
	esac
	docker run --rm --user "$$(id -u):$$(id -g)" -e HOME=/tmp -v "$$WORK":/w -w /w/client $(NODE_IMAGE) sh -c 'npm ci --no-audit --no-fund >/dev/null && npm run ci && npm audit --omit=dev'
	echo "client check: OK"
