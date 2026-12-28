import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-2 R-11: at 400 % (360x225) the pinned Save bar took up most of the settings window: one line of the form showed.
describe('the save bar of a settings form in a very low window', () => {
  it('scrolls with the form instead of covering it', () => {
    const css = readFileSync(join(__dirname, 'settingsActions.css'), 'utf8')
    expect(css).toMatch(/@media \(max-height: 360px\) \{\s*\.settings-actions, \.profile-layout \.profile-savebar \{ position: static; \}/)
  })
})
