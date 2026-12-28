import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { queryKeys } from '../../data/queryKeys'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from '@penfii/api-client'
import { I18nProvider } from '../../i18n/I18nProvider'
import { api } from '../../api'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { adoptUser, completeUserSessionClear } from '../../app/userBoundary'
import { UnsavedBlocker } from '../../ui/UnsavedBlocker'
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

describe('signing out with unsent writing kept in this browser (M62)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    completeUserSessionClear(new QueryClient())
    localStorage.clear()
  })

  it('names what is kept, in every tab, and signs out only on "Remove and sign out"', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    // One Doc written in two tabs is one Doc; a new ticket; a comment.
    localStorage.setItem('penfii.doc.editDraft.v2:u1:d1:tabA', '{}')
    localStorage.setItem('penfii.doc.editDraft.v2:u1:d1:tabB', '{}')
    localStorage.setItem('penfii.ticketDraft.v1:u1:w:p:project', '{}')
    localStorage.setItem('penfii.commentDraft.v2:u1:ticket:t1:tabA', '{}')
    mount(new QueryClient())
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toMatch(/1 document\(s\), 1 new ticket\(s\), 1 comment\(s\)/)
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(logout).not.toHaveBeenCalled()
    expect(screen.queryByText('sign-in page')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove and sign out' }))
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(logout).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('penfii.doc.editDraft.v2:u1:d1:tabA')).toBeNull()
    expect(localStorage.getItem('penfii.signedOut')).not.toBeNull()
  })
})

// UI-2: failed and unanswered sends are lost with a sign-out too.
describe('signing out with messages not sent', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    completeUserSessionClear(new QueryClient())
    adoptUser('u1')
    sessionStorage.clear()
    localStorage.clear()
  })

  const kept = (...targets: string[]) => sessionStorage.setItem('penfii.outbox.v1:u1', JSON.stringify(targets.map((target) => (
    { target, text: 'not sent', idempotencyKey: target, keys: [], fileIds: [] }
  ))))
  const signedIn = () => {
    adoptUser('u1')
    const client = new QueryClient()
    client.setQueryData(queryKeys.me, { id: 'u1' })
    return client
  }

  it.each([[false], [true]])('counts them in the question (with drafts too: %s)', async (drafts) => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const client = signedIn()
    kept('u1/w/c/', 'u1/w/c/root')
    if (drafts) localStorage.setItem('penfii.ticketDraft.v1:u1:w:p:project', '{}')
    mount(client)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Messages that failed or are not answered yet: 2.')
    expect(dialog.textContent?.includes('1 new ticket(s)')).toBe(drafts)
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(logout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove and sign out' }))
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(sessionStorage.getItem('penfii.outbox.v1:u1')).toBeNull()
  })
})

// Found by the independent review: signing out from the tab that held the editor left the text on screen behind a second question.
describe('signing out from a screen with unsaved changes (M62)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    completeUserSessionClear(new QueryClient())
    adoptUser('u1')
    localStorage.clear()
  })

  function mountEditor(kept: boolean) {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    adoptUser('u1')
    vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const router = createMemoryRouter([
      { path: '/w/x', element: <><p>text being written</p><LogoutButton /><UnsavedBlocker active kept={kept} /></> },
      { path: '/login', element: <p>sign-in page</p> },
    ], { initialEntries: ['/w/x'] })
    render(<QueryClientProvider client={new QueryClient()}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
  }

  it('names changes that no draft keeps, and after the answer nothing holds them on the screen', async () => {
    mountEditor(false)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByText(/unsaved changes on this screen/)).toBeTruthy()
    expect(api.logout).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove and sign out' }))
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(screen.queryByText('text being written')).toBeNull()
  })

  it('counts a kept Doc once, as a document, and leaves the editor without a second question', async () => {
    mountEditor(true)
    localStorage.setItem('penfii.doc.editDraft.v2:u1:d1:tabA', '{"v":2}')
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const question = await screen.findByText(/This browser holds writing that was not sent/)
    expect(question.textContent).toContain('1 document(s)')
    expect(question.textContent).not.toContain('unsaved changes on this screen')
    fireEvent.click(screen.getByRole('button', { name: 'Remove and sign out' }))
    expect(await screen.findByText('sign-in page')).toBeTruthy()
  })
})
