/**
 * An import without an extension (`./InternalLink`) resolves to whichever file the resolver finds first. On a
 * case-insensitive file system (the default on Windows and macOS) two modules whose paths differ only in letter case
 * and extension are the same specifier: `InternalLink.tsx` and `internalLink.ts` once made `./InternalLink` load the
 * parser instead of the component there. This keeps such a pair from coming back anywhere in the client's packages
 * and apps.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const client = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const roots = ['packages', 'apps'].map((dir) => path.join(client, dir))
const moduleFile = /\.(tsx?|jsx?|mjs|cjs)$/
const skipped = new Set(['node_modules', 'dist', 'build', 'coverage', 'test-results', 'playwright-report'])

function modulePaths(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipped.has(entry.name) || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) modulePaths(full, found)
    else if (moduleFile.test(entry.name)) found.push(path.relative(client, full).replace(moduleFile, ''))
  }
  return found
}

describe('module paths', () => {
  it('has no two modules whose import specifiers differ only in letter case', () => {
    const byFolded = new Map<string, Set<string>>()
    for (const specifier of roots.flatMap((root) => modulePaths(root))) {
      const folded = specifier.toLowerCase()
      byFolded.set(folded, (byFolded.get(folded) ?? new Set()).add(specifier))
    }
    const clashes = [...byFolded.values()].filter((names) => names.size > 1).map((names) => [...names].sort())
    expect(clashes).toEqual([])
  })
})
