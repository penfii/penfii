import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-2 R-14: "Set up" stretched across the card with its words at the left, and looked like an empty field.
describe('the button of the two-step verification card', () => {
  it('is as wide as its words', () => {
    const css = readFileSync(join(__dirname, 'shell.css'), 'utf8')
    expect(css).toMatch(/\.settings-card\.account-mfa > button \{[^}]*justify-self: start/)
  })
})
