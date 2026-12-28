import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import type { DocActivityItem } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { FeedRow } from './DocHome'

const LONG = 'An assistant with a very long name that its maker chose for it'
const item = (via: string | null): DocActivityItem => ({
  kind: 'CREATED', docId: 'p1', title: 'Plan', projectId: null, projectName: null, actorId: 'u1', actorName: 'Alice',
  at: '2026-10-20T00:00:00Z', firstAt: '2026-10-20T00:00:00Z', count: 1, detail: null, via,
})

function mount(locale: string, via: string | null) {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale)
  return render(
    <QueryClientProvider client={new QueryClient()}><I18nProvider><MemoryRouter><ul><FeedRow item={item(via)} /></ul></MemoryRouter></I18nProvider></QueryClientProvider>,
  )
}

describe('the app a thing was done through, in Doc activity', () => {
  it.each([
    ['en-US', `via ${LONG}`],
    ['ko-KR', `${LONG} 앱을 통해`],
  ])('follows the sentence in %s, with the whole name to read', async (locale, text) => {
    mount(locale, LONG)
    const chip = await screen.findByText(text)
    expect(chip.getAttribute('title')).toBe(LONG)
    expect(chip.className).toBe('via-chip')
    expect(chip.parentElement?.textContent).toContain('Alice')
  })

  it('is not there for what was done without one', async () => {
    const view = mount('en-US', null)
    await screen.findByText('Plan')
    expect(view.container.querySelector('.via-chip')).toBeNull()
  })
})
