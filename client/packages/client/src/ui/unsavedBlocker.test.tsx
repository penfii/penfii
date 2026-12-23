import { act, cleanup, render, screen } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UnsavedBlocker } from './UnsavedBlocker'
import { markSessionExpired } from '../app/sessionExpiry'
import { I18nProvider } from '../i18n/I18nProvider'

beforeEach(() => {
  sessionStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
})
afterEach(() => cleanup())

function mountDraft() {
  const router = createMemoryRouter([
    { path: '/doc', element: <UnsavedBlocker active /> },
    { path: '/login', element: <p>sign-in page</p> },
  ], { initialEntries: ['/doc'] })
  render(<I18nProvider><RouterProvider router={router} /></I18nProvider>)
  return router
}

describe('the unsaved-changes question and the end of the session (SI-13)', () => {
  it('asks before an ordinary navigation leaves a draft', async () => {
    const router = mountDraft()
    await act(() => router.navigate('/login'))
    expect(router.state.location.pathname).toBe('/doc')
    expect(screen.getByRole('dialog', { hidden: true })).toBeTruthy()
  })

  it('does not ask when the session has ended: saving cannot work and the draft is kept in this browser', async () => {
    const router = mountDraft()
    markSessionExpired()
    await act(() => router.navigate('/login'))
    expect(router.state.location.pathname).toBe('/login')
  })
})

describe('several guards on one screen (PFI-258)', () => {
  it('still asks when a guard with nothing to lose was mounted after the one with a draft', async () => {
    const router = createMemoryRouter([
      { path: '/doc', element: <><UnsavedBlocker active /><UnsavedBlocker active={false} /></> },
      { path: '/login', element: <p>sign-in page</p> },
    ], { initialEntries: ['/doc'] })
    render(<I18nProvider><RouterProvider router={router} /></I18nProvider>)
    await act(() => router.navigate('/login'))
    expect(router.state.location.pathname).toBe('/doc')
  })
})
