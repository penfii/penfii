# Working in this repository (agents and contributors)

Build, test and release commands are in `docs/development.md` and `CONTRIBUTING.md`. "Where things are" in
`docs/development.md` says where code belongs and what a new route, tool, setting or query needs. This file holds the
rules that are easy to break while testing against a deployment.

## Checks before a commit and after the last change

- While working, run the checks of the part you changed (`server/` and `client/` Makefiles, `docs/development.md`).
- A branch is ready to merge into `main` only when `make ci` (every GitHub CI job on a clean clone of the commit) has
  passed on its final commit and `make ci-status` passes. Report the commit and tree SHA that `make ci-status` prints;
  never call a branch ready from an earlier run, from a partial run (`JOBS=...`) or from checks of the working tree.
- Any change after that run (a new commit, an amend, a rebase, a file added by `git add -A`) needs `make ci` again;
  `make ci-status` fails until it has run.
- A CI failure on GitHub that `make ci` did not show is a defect of the local CI or of a test: find out why and fix
  that, not only the one failure.
- A test that fails only sometimes is a bug. Find the race (control the order or the cancellation point in the test) instead of retrying or waiting longer.
- Stage files by name. Review `git status` and `git diff --cached --stat` before every commit: temporary configs and
  scripts must not be committed. Knip and CI fail on an unused file; do not add ignores to hide one.
- A test must not depend on the machine's speed: GitHub's runner can be several times slower than this machine. Size
  its work to what it checks, and reach a race by controlling the order (for example by polling a future once by hand), not by timing.
- Do not weaken a check (no `continue-on-error`, no broad ignores, no retries or longer timeouts to hide a flaky test).

## Testing against a shared or real deployment

- Use test accounts, projects and channels made for the test, and name them so they can be found and cleaned up
  (`qa-*`, `e2e-*`). Never use a person's account or a workspace that holds real work.
- Do not edit or delete security data or other state of a running service by hand: authentication throttle rows
  (`auth_throttle`), sessions, grants, roles, audit entries, or another person's data. Use the product's own
  commands (`admin-cli`, the API, the web app) on the test accounts only.
- When a login is throttled (HTTP 429), stop at once. Do not poll or retry: each failed or blocked attempt can extend
  the lock. Wait until the lock expires (about 15 minutes after the last failure) and then try once. Do not delete
  throttle rows; if a lock blocks real work, ask the deployment's operator.
- Make sure a test account's password is set before a run starts. A run that starts first fails with 401 and then with 429.
- Run the end-to-end suite against a non-loopback origin only through `E2E_BASE_URL` and `E2E_REMOTE_ORIGIN`
  (see `docs/development.md`), and only for a deployment you may write test data to.
- Do not deploy, push, tag, publish images or create a release without the owner's explicit approval for that action.
  Read-only checks of a deployment need no approval; changes to it do.
- Disable test accounts when the work is finished and report the test data left behind.
