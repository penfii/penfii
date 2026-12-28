import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { MarkdownView } from './index'

// L10: a nested checklist was indented about 5px a level (the list's 1.4rem less the item's -1.1rem), so the levels
// could not be told apart.
afterEach(cleanup)
const css = readFileSync(join(__dirname, 'markdown.css'), 'utf8')
const rem = (rule: RegExp) => Number(/(-?[\d.]+)(?:rem)?/.exec(rule.exec(css)?.[1] ?? '')?.[1] ?? NaN)

describe('a nested checklist (L10)', () => {
  it('is drawn as lists of task items the stylesheet can find', () => {
    const { container } = render(<I18nProvider><MarkdownView context="document" source={'- [ ] one\n  - [ ] two\n    - [x] three'} /></I18nProvider>)
    const lists = container.querySelectorAll('ul.contains-task-list')
    expect(lists).toHaveLength(3)
    expect(container.querySelectorAll('li.task-list-item')).toHaveLength(3)
  })

  it('steps each level in by at least 1.2rem, and keeps the top level at the text edge', () => {
    const nested = rem(/\.md-body li > ul\.contains-task-list\s*\{[^}]*?padding-inline-start:\s*([^;}]+)/)
    const top = rem(/\.md-body ul\.contains-task-list\s*\{[^}]*?padding-inline-start:\s*([^;}]+)/)
    const item = /\.md-body li\.task-list-item\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(item).not.toMatch(/margin-inline-start:\s*-/)
    expect(top).toBe(0)
    expect(nested).toBeGreaterThanOrEqual(1.2)
  })
})

// UI-1-R-5: the phone's 24px size for checkboxes one can press also drew the read-only boxes of a text, out of line.
describe('a checklist on a phone', () => {
  it('draws the read-only box at the size of its text', () => {
    const rule = /\.mobile-shell \.md-body input\[type="checkbox"\]:disabled\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(rule).toMatch(/width:\s*1rem/)
    expect(rule).toMatch(/height:\s*1rem/)
  })
})
