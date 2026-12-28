import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { lazy, Suspense } from 'react'
import { Route, RouterProvider, Routes, createMemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../modules/attention/useUnread', () => ({ useUnread: () => ({ count: 0, capped: false }) }))

import { I18nProvider } from '../i18n/I18nProvider'
import { TabBar } from '../mobile/TabBar'
import { ScreenLoading } from './ScreenLoading'
import { tracked } from './screenLoads'

afterEach(cleanup)

// UI-1-O-4: on a slow link a click on the navigation changed nothing until the next screen had been downloaded.
describe('a screen that is still being downloaded', () => {
  it('is said at once and marked in the navigation, while the old screen stays', async () => {
    let arrive!: () => void
    const load = () => new Promise<{ default: () => React.ReactElement }>((resolve) => { arrive = () => resolve({ default: () => <p>new screen</p> }) })
    const Next = lazy(tracked(load))
    const router = createMemoryRouter([{ path: '*', element: (
      <>
        <Suspense fallback={null}>
          <Routes>
            <Route path="/w/w" element={<p>old screen</p>} />
            <Route path="/w/w/inbox" element={<Next />} />
          </Routes>
        </Suspense>
        <Routes>
          <Route path="/w/w" element={<TabBar workspaceId="w" active="home" />} />
          <Route path="/w/w/inbox" element={<TabBar workspaceId="w" active="inbox" />} />
        </Routes>
      </>
    ) }], { initialEntries: ['/w/w'] })
    render(<I18nProvider><ScreenLoading /><RouterProvider router={router} /></I18nProvider>)
    const current = () => screen.getAllByRole('link').filter((link) => link.getAttribute('aria-current') === 'page').map((link) => link.getAttribute('href'))
    expect(current()).toEqual(['/w/w'])
    expect(screen.queryByRole('status')).toBeNull()

    await act(async () => { fireEvent.click(screen.getAllByRole('link')[1]!) })
    expect(screen.getByText('old screen')).toBeTruthy()
    expect(current(), 'the mark moved with the click').toEqual(['/w/w/inbox'])
    expect(screen.getByRole('status')).toBeTruthy()

    await act(async () => { arrive() })
    expect(await screen.findByText('new screen')).toBeTruthy()
    expect(current()).toEqual(['/w/w/inbox'])
    expect(screen.queryByRole('status')).toBeNull()
  })
})
