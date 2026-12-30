import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// UI-1 O-9: a read that failed offers a Retry. A screen says so with `QueryError`, never with a bare paragraph, which would
// stay until the person leaves and comes back. One check over every screen, read from the source.

const root = fileURLToPath(new URL('..', import.meta.url))
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name)
  if (statSync(path).isDirectory()) return files(path)
  return name.endsWith('.tsx') && !name.includes('.test.') ? [path] : []
})
/** Writes, not reads: the person tries those again with the button that sent them. */
const WRITES = ['creation', 'run', 'retry', 'bulk', 'act', 'create']

describe('a failed read can be tried again (UI-1 O-9)', () => {
  it('is never a paragraph without a button', () => {
    const bare = files(root).flatMap((path) => readFileSync(path, 'utf8').split('\n').flatMap((line, index) => {
      const found = /(?<![!\w])(\w+)\.isError\b[^?{]*(?:\?|\)\s*return)\s*(?:[\w.]+\.isError\s*\?\s*)?<(?:p|small)\b/.exec(line)
      return found && !line.includes('refetch') && !WRITES.includes(found[1]!) ? [`${relative(root, path)}:${index + 1}`] : []
    }))
    expect(bare).toEqual([])
  })
})
