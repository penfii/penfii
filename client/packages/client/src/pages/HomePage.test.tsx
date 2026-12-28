import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/I18nProvider'
import { HomePage } from './HomePage'

vi.mock('../api', () => ({ api: new Proxy({}, { get: () => vi.fn().mockResolvedValue([]) }) }))
const phone = vi.hoisted(() => ({ value: false }))
vi.mock('../design/useIsMobile', () => ({ useIsMobile: () => phone.value }))
afterEach(cleanup)

const open = (isPhone: boolean) => {
  phone.value = isPhone
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { enabled: false } } })}>
      <I18nProvider>
        <MemoryRouter initialEntries={['/w/w']}>
          <Routes><Route path="/w/:workspaceId" element={<HomePage />} /></Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
}
const links = () => screen.queryAllByRole('link').map((link) => link.getAttribute('href'))

describe('the ways to Saved and Recent visits on Home (UI-3 R-2)', () => {
  it('are on the page of a wide window', () => {
    open(false)
    expect(links()).toEqual(expect.arrayContaining(['/w/w/saved', '/w/w/recent']))
  })

  it('are not said twice on a phone, whose shortcuts have them', () => {
    open(true)
    expect(links()).not.toContain('/w/w/saved')
    expect(links()).not.toContain('/w/w/recent')
  })
})
