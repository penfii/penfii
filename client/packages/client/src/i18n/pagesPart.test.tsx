import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { lazy, Suspense } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// PFI-277: the texts that only later screens draw are the "pages" part. Here a screen is drawn with that part alone on top
// of the main catalog, the way the app loads it: the test setup, which loads every part for the other tests, is dropped.
vi.mock('../api', () => ({ api: { getDrafts: vi.fn().mockResolvedValue([]) } }))

beforeEach(() => {
  vi.resetModules()
  localStorage.setItem('penfii.locale', 'ko-KR')
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.doUnmock('./pages.ko')
  vi.restoreAllMocks()
})

async function openDrafts() {
  const [{ I18nProvider, useI18n }, catalog, { withTexts }] = await Promise.all([import('./I18nProvider'), import('./catalog'), import('./withTexts')])
  await catalog.loadCatalog('ko-KR')
  expect(catalog.partLoaded('ko-KR', 'pages')).toBe(false)
  const load = withTexts(() => import('../modules/personal/DraftsPage'), 'DraftsPage')
  const Drafts = lazy(async () => ({ default: (await load()).DraftsPage }))
  function SwitchLanguage() {
    const { setLocale } = useI18n()
    return <button type="button" onClick={() => setLocale('en-US')}>switch</button>
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <SwitchLanguage />
        <MemoryRouter initialEntries={['/w/w1/drafts']}>
          <Routes><Route path="/w/:workspaceId/drafts" element={<Suspense fallback={null}><Drafts /></Suspense>} /></Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
  return catalog
}

it('draws a screen with the "pages" part, and keeps its texts when the language is switched', async () => {
  const reported = vi.spyOn(console, 'error')
  await openDrafts()
  expect(await screen.findByText('초안이 없습니다')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'switch' }))
  expect(await screen.findByText('No drafts')).toBeTruthy()
  expect(document.body.textContent).not.toContain('drafts.')
  expect(reported.mock.calls.filter(([text]) => String(text).startsWith('i18n:'))).toEqual([])
})

it('says where the screen would be that its texts could not be fetched, and keeps the page around it', async () => {
  vi.doMock('./pages.ko', () => { throw new TypeError('Failed to fetch dynamically imported module') })
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'))
  await openDrafts()
  expect((await screen.findByRole('alert')).textContent).toContain('새로 고쳐')
  expect(screen.getByRole('button', { name: 'switch' })).toBeTruthy()
})

it('asks for the texts without waiting for the code', async () => {
  const [catalog, { withTexts }] = await Promise.all([import('./catalog'), import('./withTexts')])
  let answer: (module: { Screen: () => null }) => void = () => undefined
  const code = new Promise<{ Screen: () => null }>((resolve) => { answer = resolve })
  const loading = withTexts(() => code, 'Screen')()
  // The code is still on the wire: the texts arrive all the same.
  await vi.waitFor(() => expect(catalog.partLoaded('ko-KR', 'pages')).toBe(true))
  answer({ Screen: () => null })
  await loading
})
