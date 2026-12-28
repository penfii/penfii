/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest'
import { ko } from './messages.ko'
import { loadCatalog } from './catalog'

/*
 * The main catalog is part of the first load and holds only what the first load can draw; every other text is in a part.
 * This follows the static imports from the package's entry (what the bundler puts in the first load) and fails when a file
 * there names a text that is not in the main catalog: it would be drawn as its key before the part arrives.
 * A key is found as a whole string, or by the fixed start of a built one (`t(`admin.section.${section}`)`).
 */
const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/*.test.*'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>

const resolve = (from: string, spec: string): string | undefined => {
  if (!spec.startsWith('.')) return undefined
  const parts = from.split('/').slice(0, -1)
  for (const step of spec.split('/')) {
    if (step === '.') continue
    if (step === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop()
    else parts.push(step)
  }
  const base = parts.join('/')
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].map((path) => (path.startsWith('.') ? path : `./${path}`)).find((path) => path in sources)
}

function firstLoad(): string[] {
  const seen = new Set<string>()
  const waiting = ['../index.ts']
  for (let file = waiting.pop(); file; file = waiting.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    for (const [, clause, spec] of sources[file].matchAll(/^\s*(?:import|export)\s+(?!type\b)((?:[^'"]*?\sfrom\s*)?)['"]([^'"]+)['"]/gm)) {
      // `import { type A, type B }` brings no code with it.
      const names = /^\{([^}]*)\}/.exec(clause)?.[1].split(',').map((name) => name.trim()).filter(Boolean)
      if (names && names.length > 0 && names.every((name) => name.startsWith('type '))) continue
      const next = resolve(file, spec)
      if (next) waiting.push(next)
    }
  }
  return [...seen].filter((file) => !/essages(\.ko|\.en)?\.ts$|\/(pages|pagesOwn)\.(ko|en)\.ts$/.test(file))
}

describe('the texts of the first load', () => {
  it('are all in the main catalog', async () => {
    const all = Object.keys(await loadCatalog('ko-KR'))
    const main = new Set(Object.keys(ko))
    const files = firstLoad()
    expect(files).toContain('../shell/WorkspaceShell.tsx')
    const missing: string[] = []
    for (const file of files) {
      const text = sources[file]
      const whole = new Set([...text.matchAll(/['"`]([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)['"`]/g)].map((match) => match[1]))
      const starts = [...text.matchAll(/`([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*\.)\$\{/g)].map((match) => match[1])
      for (const key of all) {
        if (!main.has(key) && (whole.has(key) || starts.some((start) => key.startsWith(start)))) missing.push(`${file}: ${key}`)
      }
    }
    expect(missing).toEqual([])
  })
})
