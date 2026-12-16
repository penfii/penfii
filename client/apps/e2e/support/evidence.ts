import { mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { TestInfo } from '@playwright/test'

/**
 * Where a test keeps a file meant for review even when it passes (a screenshot of a state, a measurement): the run's own
 * folder, `<E2E_ARTIFACTS_DIR>/evidence/<spec>/<engine>/<name>`, so runs and engines never overwrite each other. Without a
 * run folder (Playwright started by hand) it is the test's output folder. The run folder is git-ignored and private (0700):
 * a screenshot can show test data and links, so it is copied out by hand only when a report needs it.
 */
export function evidencePath(info: TestInfo, name: string): string {
  const root = process.env.E2E_ARTIFACTS_DIR
  if (!root) return info.outputPath(name)
  const folder = join(root, 'evidence', basename(info.file).replace(/\.spec\.ts$/, ''), info.project.name)
  mkdirSync(folder, { recursive: true })
  return join(folder, name)
}
