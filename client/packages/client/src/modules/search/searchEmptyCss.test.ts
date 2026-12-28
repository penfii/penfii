// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// UI-1-R-12: what the empty result shows under its title sat against the left edge, unlike everything else on the screen.
describe('the empty search result', () => {
  it('keeps the side margin of the page', () => {
    const css = readFileSync(join(__dirname, '../work/work.css'), 'utf8')
    const spaced = /^(\.search-page > [^{]*)\{ margin-inline: var\(--space-4\); \}/m.exec(css)?.[1] ?? ''
    document.body.innerHTML = '<div class="search-page"><div class="search-empty"></div></div>'
    expect(document.querySelector('.search-empty')!.matches(spaced.trim())).toBe(true)
  })
})
