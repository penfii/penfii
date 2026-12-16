#!/usr/bin/env node
// The unit tests of `npm run ci` (and so of GitHub's client-check job and `make ci`), in an order shuffled by a seed taken
// from the commit (PFI-121): the same commit always runs in the same order, so a failure reproduces from the printed seed,
// and other commits try other orders, so a test that needs the tests before it is found. No random seed and no retry.
// The seed is PENFII_UNIT_TEST_SEED (scripts/ci/client-check.sh sets it from `git rev-parse HEAD`, as the CI container has no
// git), else the first 8 hex digits of HEAD read here.
import { execFileSync, spawnSync } from 'node:child_process'

const given = process.env.PENFII_UNIT_TEST_SEED
let seed
let source
if (given !== undefined && given !== '') {
  if (!/^\d+$/.test(given)) {
    console.error(`PENFII_UNIT_TEST_SEED must be a whole number, got ${JSON.stringify(given)}`)
    process.exit(2)
  }
  seed = Number(given)
  source = 'PENFII_UNIT_TEST_SEED'
} else {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  seed = Number.parseInt(head.slice(0, 8), 16)
  source = `commit ${head.slice(0, 12)}`
}
console.log(`Unit tests in a shuffled order, seed ${seed} (${source}).`)
console.log(`Reproduce: cd client && npm test -- --sequence.shuffle --sequence.seed=${seed} [file ...]`)
const run = spawnSync('npx', ['--no-install', 'vitest', 'run', '--maxWorkers=2', '--sequence.shuffle', `--sequence.seed=${seed}`], { stdio: 'inherit' })
process.exit(run.status ?? 1)
