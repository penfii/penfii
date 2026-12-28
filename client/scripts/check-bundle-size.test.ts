import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const script = fileURLToPath(new URL('./check-bundle-size.mjs', import.meta.url))
const CHUNKS = {
  'MarkdownView-a.js': 'you may need to load it first; Markdown renderer used outside MarkdownView',
  'mermaid.core-a.js': 'No diagram type detected',
  'DocTree-a.js': 'doc-tree-wrap',
  'pdf-a.js': 'GlobalWorkerOptions',
}
let dist = ''

/** Runs the check on a built app of the given files. */
function check(entry: string, chunks: Record<string, string>) {
  dist = mkdtempSync(join(tmpdir(), 'bundle-'))
  mkdirSync(join(dist, 'assets'))
  writeFileSync(join(dist, 'index.html'), '<script src="/assets/index-a.js"></script>')
  for (const [file, text] of Object.entries({ ...chunks, 'index-a.js': entry, 'messages.en-a.js': '', 'messages.ko-a.js': '' })) writeFileSync(join(dist, 'assets', file), text)
  return spawnSync(process.execPath, [script, dist], { encoding: 'utf8' })
}

afterEach(() => rmSync(dist, { recursive: true, force: true }))

describe('the bundle check', () => {
  it('passes when each kept-out code is in its own chunk and not in the entry', () => {
    expect(check('app', CHUNKS).status).toBe(0)
  })

  it('fails when kept-out code is in the entry', () => {
    const run = check('app No diagram type detected', CHUNKS)
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('Mermaid (loads with the first diagram) is in the first load (assets/index-a.js)')
  })

  it('fails on a sign that no chunk carries, which could never find anything', () => {
    const run = check('app', { ...CHUNKS, 'pdf-a.js': 'renamed' })
    expect(run.status).toBe(1)
    expect(run.stderr).toContain('PDF.js (loads when a PDF preview is opened): /GlobalWorkerOptions/ is in no chunk')
  })
})
