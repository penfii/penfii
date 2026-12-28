import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-2 R-5: the kinds of permission of a connected app ran into each other as one block of text.
describe('the permissions of a connected app', () => {
  it('leave room between one kind and the next', () => {
    const css = readFileSync(join(__dirname, 'connectedApps.css'), 'utf8')
    expect(css).toMatch(/\.connected-app-scopes > div \+ div \{[^}]*margin-top: /)
  })
})
