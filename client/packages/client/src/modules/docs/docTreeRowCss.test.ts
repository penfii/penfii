import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-1-R-14: the row's buttons lay over the name, and a click on the middle of a nested name started a subpage.
describe('the actions of a Doc tree row', () => {
  const css = readFileSync(join(__dirname, 'knowledge.css'), 'utf8')
  it('have their own room beside the name instead of lying over it', () => {
    for (const rule of css.matchAll(/([^{}]*\.doc-tree-actions[^{}]*)\{([^}]*)\}/g)) expect(rule[2], rule[1]).not.toMatch(/position:\s*absolute|inset/)
    expect(css).toMatch(/\.doc-tree-actions \{[^}]*flex: none;[^}]*visibility: hidden/)
  })
})
