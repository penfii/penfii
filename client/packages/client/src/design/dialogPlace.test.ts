import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const sheets = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith('.css'))

// A dialog is often a direct child of its page. A rule that gives "every child" a margin moves it off the middle:
// the "Add to a Team" window opened in the bottom left corner.
describe('margins given to every child of a box', () => {
  it('leave a dialog where it opens', () => {
    const moving: string[] = []
    for (const file of sheets) {
      const css = readFileSync(join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      for (const [, selectors = '', body = ''] of css.matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
        const margins = [...body.matchAll(/(?:^|;)\s*margin(?:-[a-z-]+)?\s*:\s*([^;]+)/g)].map(([, value = '']) => value.trim())
        if (margins.every((value) => /^(0|auto)( (0|auto))*$/.test(value))) continue
        for (const selector of selectors.split(/,(?![^(]*\))/)) {
          const last = selector.trim()
          if (/>\s*(\*|:not\([^)]*\))$/.test(last) && !last.includes('dialog') && !KNOWN_WITHOUT_DIALOG.includes(last)) moving.push(`${file}: ${last}`)
        }
      }
    }
    expect(moving).toEqual([])
  })
})

/** Boxes that never hold a dialog. */
const KNOWN_WITHOUT_DIALOG: string[] = []
