import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadCatalog } from './catalog'
import { I18nProvider, useI18n } from './I18nProvider'
import { initialLocale } from './locale'

// UI round 1, S-4: "3,000 selected" stood beside "3000" in the same screen. A count goes to `t` or `num` as a number.

beforeAll(async () => { await loadCatalog(initialLocale()) })
afterEach(cleanup)

function Probe() {
  const { t, num } = useI18n()
  return <p data-testid="probe">{t('work.board.pickedOf', { picked: 1500, total: '2000' })} | {num(3000)}</p>
}

describe('counts', () => {
  it('writes a number in a text, and one printed alone, with group separators; a string stays as it is', () => {
    render(<I18nProvider><Probe /></I18nProvider>)
    expect(screen.getByTestId('probe').textContent).toContain('1,500')
    expect(screen.getByTestId('probe').textContent).toContain('2000')
    expect(screen.getByTestId('probe').textContent).toContain('| 3,000')
  })

  it('no text is given a count as String(…), which would skip the formatter', () => {
    const root = join(import.meta.dirname, '..')
    const raw = /\b(count|total|shown|matched|loaded|ok|failed|done|picked|selected): String\(/
    const found = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file) && !file.includes('.test.'))
      .filter((file) => raw.test(readFileSync(join(root, file), 'utf8')))
    expect(found).toEqual([])
  })
})
