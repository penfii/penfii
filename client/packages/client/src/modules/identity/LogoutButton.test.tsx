import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from '@penfii/api-client'
import { I18nProvider } from '../../i18n/I18nProvider'
import { api } from '../../api'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { completeUserSessionClear } from '../../app/userBoundary'
import { LogoutButton } from './LogoutButton'

function mount(queryClient: QueryClient) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  render(
    <QueryClientProvider client={queryClient}><I18nProvider><MemoryRouter initialEntries={['/w/x']}>
      <Routes>
        <Route path="/w/x" element={<LogoutButton />} />
        <Route path="/login" element={<p>sign-in page</p>} />
      </Routes>
    </MemoryRouter></I18nProvider></QueryClientProvider>,
  )
}

describe('signing out', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    completeUserSessionClear(new QueryClient())
  })

  it.each([
    ['answers', () => Promise.resolve()],
    ['fails (the network, the server)', () => Promise.reject(new Error('network down'))],
  ])('when the sign-out %s: holds reads while it is on the way, then ends the session and takes the person to sign in', async (_name, outcome) => {
    let settle: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { settle = resolve })
    vi.spyOn(api, 'logout').mockImplementation(() => gate.then(outcome))
    const queryClient = new QueryClient()
    queryClient.setQueryData(['space', 'w'], { channels: ['A private channel'] })
    mount(queryClient)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    // On the way: no read, the person's cache is still there for the screens that are on show.
    expect(onlineManager.isOnline()).toBe(false)
    expect(queryClient.getQueryCache().getAll()).toHaveLength(1)
    settle()
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    // The sign-in page empties the cache and lets reads go (the app's route effect does this).
    expect(onlineManager.isOnline()).toBe(false)
    completeUserSessionClear(queryClient)
    expect(onlineManager.isOnline()).toBe(true)
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })

  it('is busy while the sign-out is on its way and asks the server once however often it is clicked', async () => {
    let settle: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { settle = resolve })
    const logout = vi.spyOn(api, 'logout').mockImplementation(() => gate)
    mount(new QueryClient())
    const button = screen.getByRole('button', { name: 'Sign out' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(logout).toHaveBeenCalledTimes(1)
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect((button as HTMLButtonElement).disabled).toBe(true)
    settle()
    expect(await screen.findByText('sign-in page')).toBeTruthy()
  })

  it('gives up on a sign-out that never answers after 10 s, and then ends the session like a failed one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let signal: AbortSignal | undefined
      const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        signal = init.signal ?? undefined
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }))
      vi.stubGlobal('fetch', fetchMock)
      // The real client call, so what is under test is its bounded wait.
      vi.spyOn(api, 'logout').mockImplementation(() => createPenfiiClient().logout())
      const queryClient = new QueryClient()
      queryClient.setQueryData(['space', 'w'], { channels: ['A private channel'] })
      mount(queryClient)
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(onlineManager.isOnline()).toBe(false)
      await act(async () => { await vi.advanceTimersByTimeAsync(9_999) })
      expect(signal?.aborted).toBe(false)
      expect(screen.queryByText('sign-in page')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(signal?.aborted).toBe(true)
      expect(screen.getByText('sign-in page')).toBeTruthy()
      // One request only (no retry), and the cleanup of a failed sign-out runs: reads come back with the sign-in page.
      expect(fetchMock).toHaveBeenCalledTimes(1)
      completeUserSessionClear(queryClient)
      expect(onlineManager.isOnline()).toBe(true)
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })
})
