import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// jsdom does not lay anything out, so the rules that keep a Ticket's panel inside a phone at 200 % text are checked as written.
const css = readFileSync(new URL('./work.css', import.meta.url), 'utf8')
const rule = (selector: string) => css.split('\n').find((line) => line.startsWith(`${selector} {`)) ?? ''

describe('the head of a Ticket panel in little room', () => {
  it('breaks a long Ticket key inside its own space, so the State control beside it stays on screen', () => {
    const key = rule('.ticket-panel-head .key-button')
    expect(key).toContain('flex: 0 1 auto')
    expect(key).toContain('min-width: 0')
    expect(key).toContain('overflow-wrap: anywhere')
    expect(key).not.toContain('nowrap')
  })

  it('lets the buttons of a section heading go to the next line', () => {
    expect(rule('.ticket-section-head')).toContain('flex-wrap: wrap')
  })
})
