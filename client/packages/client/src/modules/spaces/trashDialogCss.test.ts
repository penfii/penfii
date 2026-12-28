// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-1-R-10: the screen's side margin also hit its dialogs, which are centred by margin: auto — they sat at the left edge.
describe('the dialogs of the trash screen', () => {
  it('keep their own margins', () => {
    const css = readFileSync(join(__dirname, 'lifecycle.css'), 'utf8')
    const spaced = /(\.life-trash > :not\([^)]*\))\s*\{[^}]*margin-inline/.exec(css)?.[1] ?? ''
    document.body.innerHTML = '<div class="life-trash"><dialog class="dialog"></dialog><div class="board-note"></div></div>'
    expect(spaced).not.toBe('')
    expect([...document.querySelectorAll(spaced)].map((element) => element.tagName)).toEqual(['DIV'])
  })
})
