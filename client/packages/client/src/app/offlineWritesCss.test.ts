import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-1-O-3: at the bottom the offline notice lay over the composer's buttons for as long as it showed.
describe('the offline notice', () => {
  it('stands at the top of the window, clear of the composer at the bottom', () => {
    const css = readFileSync(join(__dirname, 'offlineWrites.css'), 'utf8')
    expect(css).toMatch(/\.offline-write-notice \{[^}]*\btop: /)
    expect(css).not.toMatch(/\bbottom:/)
  })
})
