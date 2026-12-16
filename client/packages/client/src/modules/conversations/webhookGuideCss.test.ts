import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// jsdom does not lay anything out, so the rules that decide the guide's width and the scroll hint are checked as written.
const css = readFileSync(new URL('./webhookGuide.css', import.meta.url), 'utf8')

describe('the integration guide styles', () => {
  it('sets the wide dialog width only above the phone breakpoint, so the phone sheet keeps its full width', () => {
    const rule = css.indexOf('dialog.dialog:has(.webhook-guide) {')
    expect(rule).toBeGreaterThan(-1)
    const gate = css.lastIndexOf('@media', rule)
    expect(css.slice(gate, rule)).toMatch(/@media \(min-width: 641px\) \{\s*$/)
    expect(css.slice(0, gate)).not.toContain('dialog.dialog:has(.webhook-guide) {')
  })

  it('keeps the code unwrapped and scrollable with a visible scroll hint', () => {
    const rule = css.slice(css.indexOf('.webhook-guide-code {'), css.indexOf('.webhook-guide-code:focus-visible'))
    expect(rule).toContain('white-space: pre')
    expect(rule).toContain('overflow: auto')
    expect(rule).toContain('scrollbar-width: thin')
    expect(rule).toContain('background-attachment: local, local, scroll, scroll')
  })
})
