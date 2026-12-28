import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// UI-1 C-4, C-5, C-6: a form (or the result that takes its place) with no layout of its own lets a button or a note touch
// what is above it. One check over all of them, read from the source.

const root = fileURLToPath(new URL('..', import.meta.url))
const files = (dir: string, suffix: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name)
  if (statSync(path).isDirectory()) return files(path, suffix)
  return name.endsWith(suffix) && !name.includes('.test.') ? [path] : []
})

/** Classes that lay their children out by themselves, wherever they stand: a rule for exactly that class with flex or grid. */
const laidOut = new Set(files(root, '.css').flatMap((path) =>
  [...readFileSync(path, 'utf8').matchAll(/(?<=^|[},/]\s*)\.([\w-]+)\s*\{([^}]*)\}/g)]
    .filter((rule) => /display:\s*(grid|flex)/.test(rule[2]!)).map((rule) => rule[1]!)))

/** The opening tag that starts at `from`: up to the first `>` outside braces. */
function openingTag(source: string, from: number) {
  let depth = 0
  for (let at = from; at < source.length; at += 1) {
    if (source[at] === '{') depth += 1
    else if (source[at] === '}') depth -= 1
    else if (source[at] === '>' && depth === 0) return source.slice(from, at + 1)
  }
  return source.slice(from)
}

describe('every form has a layout (UI-1 C-5, C-6)', () => {
  it('gives each form a class that spaces what is in it', () => {
    const bare: string[] = []
    for (const path of files(root, '.tsx')) {
      const source = readFileSync(path, 'utf8')
      const name = relative(root, path)
      for (const match of source.matchAll(/<form\b/g)) {
        const tag = openingTag(source, match.index)
        const classes = /className="([^"]*)"/.exec(tag)?.[1]?.split(' ') ?? []
        // A search box of one line; and the cards of the signed-out pages, which `.gate-panel .card` lays out.
        const exempt = tag.includes('role="search"') || (name.startsWith('modules/identity/') && classes.includes('card'))
        if (!exempt && !classes.some((one) => laidOut.has(one))) bare.push(`${name}:${source.slice(0, match.index).split('\n').length} ${classes.join(' ')}`)
      }
    }
    expect(bare).toEqual([])
  })

  it('stacks the result of an invitation and what follows it', () => {
    expect(readFileSync(join(root, 'modules/admin/InviteResult.tsx'), 'utf8')).toContain('className="invite-result stack"')
    expect(readFileSync(join(root, 'shell/create.tsx'), 'utf8')).toContain('<div ref={result} className="stack">')
  })
})
