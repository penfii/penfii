import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-1-R-8: the grid column grew to the width of the editor's tools, so the dialog cut the text, the name and the buttons off.
describe('the template editor in its dialog', () => {
  it('keeps its one column inside the dialog', () => {
    const css = readFileSync(join(__dirname, 'knowledge.css'), 'utf8')
    expect(/\.doc-template-edit\s*\{([^}]*)\}/.exec(css)?.[1] ?? '').toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/)
  })

  it('keeps each editor tool on one line in a narrow box (the rest go to “…”)', () => {
    const css = readFileSync(join(__dirname, '../markdown-editor/markdownEditor.css'), 'utf8')
    expect(/\n\.md-toolbar button \{([^}]*)\}/.exec(css)?.[1] ?? '').toMatch(/white-space:\s*nowrap/)
  })
})
