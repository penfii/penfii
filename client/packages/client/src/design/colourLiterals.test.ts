import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * L25: every colour comes from `tokens.css`, which gives it a light and a dark value, so no screen keeps a light colour in
 * the dark theme (the Board's columns were cream there, 1.04:1). A literal colour anywhere else in the CSS fails here.
 * The person's own colours (label colours) arrive as data in a `style` attribute, never in a stylesheet.
 */
const ROOT = join(__dirname, '..')
const TOKENS = 'design/tokens.css'

/** Literals that must stay, each with its reason. Keep this short; it is empty today. */
const ALLOWED: Array<{ file: string; literal: string; why: string }> = []

const NAMED = ['white', 'black', 'red', 'green', 'blue', 'gray', 'grey', 'yellow', 'orange', 'purple', 'pink', 'silver', 'navy', 'maroon', 'olive', 'teal', 'aqua', 'fuchsia', 'lime', 'brown', 'beige', 'ivory', 'gold']
const LITERAL = new RegExp(`#[0-9a-fA-F]{3,8}\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\\(|(?<![-\\w])(?:${NAMED.join('|')})(?![-\\w])`, 'gi')

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : cssFiles(path)
    return entry.name.endsWith('.css') ? [path] : []
  })
}

/** Comments become spaces of the same length, so line numbers stay right and a word in prose is not a colour. */
const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))

/**
 * A mask uses only the alpha of its gradient (`#000 88%, transparent`): the colour is never painted, so it does not follow
 * the theme and is not a colour to choose. Its declarations are skipped.
 */
const withoutMasks = (text: string) => text.replace(/(?<![-\w])mask(?:-image)?\s*:[^;}]*/g, (mask) => ' '.repeat(mask.length))

function literalColours(css: string): Array<{ line: number; literal: string }> {
  const found: Array<{ line: number; literal: string }> = []
  withoutComments(css).split('\n').map(withoutMasks).forEach((text, index) => {
    for (const match of text.matchAll(LITERAL)) found.push({ line: index + 1, literal: match[0] })
  })
  return found
}

describe('colours come from the tokens (L25)', () => {
  it('finds hex, functional and named colours, and ignores comments, white-space and token names', () => {
    const css = '/* a white card, #fff */\n.a { white-space: nowrap; color: var(--text); mask-image: linear-gradient(#000 80%, transparent); }\n.b { color: #fff; background: rgba(0, 0, 0, .2); border-color: white; }\n.c { --tone-red: 1; }'
    expect(literalColours(css)).toEqual([
      { line: 3, literal: '#fff' },
      { line: 3, literal: 'rgba(' },
      { line: 3, literal: 'white' },
    ])
  })

  it('has no literal colour in any stylesheet but tokens.css', () => {
    const misses = cssFiles(ROOT)
      .map((path) => relative(ROOT, path).split('\\').join('/'))
      .filter((file) => file !== TOKENS)
      .flatMap((file) => literalColours(readFileSync(join(ROOT, file), 'utf8'))
        .filter(({ literal }) => !ALLOWED.some((allowed) => allowed.file === file && allowed.literal.toLowerCase() === literal.toLowerCase()))
        .map(({ line, literal }) => `${file}:${line} ${literal}`))
    expect(misses, `use a token from ${TOKENS} (add one with a light and a dark value)`).toEqual([])
  })
})
