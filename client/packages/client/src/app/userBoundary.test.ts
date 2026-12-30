// @vitest-environment jsdom
import { QueryClient, QueryObserver, onlineManager } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient, getAuthEpoch, isApiError } from '@penfii/api-client'
import { dropReturn, peekReturn, rememberReturn, takeReturn } from './returnTo'
import { adoptUser, completeUserSessionClear, endUserSession, holdUserReads, lastUserId, purgeUserStorage } from './userBoundary'
import { openLiveSocket } from '../realtime/liveSocket'
import { highlightGeneration, readHighlight, storeHighlight } from '../markdown/highlightCache'

describe('the boundary between two people on one browser', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('refuses the answer of a request that was asked under an earlier session', async () => {
    let finish: (response: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { finish = resolve })))
    const queryClient = new QueryClient()
    const pending = createPenfiiClient().me().catch((caught: unknown) => caught)
    const before = getAuthEpoch()
    endUserSession(queryClient, { forget: false })
    expect(getAuthEpoch()).toBe(before + 1)
    finish(new Response(JSON.stringify({ id: 'u-a', email: 'a@example.test', displayName: 'A' }), { status: 200 }))
    const outcome = await pending
    expect(outcome).toBeDefined()
    expect(isApiError(outcome) ? outcome.code : (outcome as Error).name).toMatch(/session_changed|AbortError/)
  })

  it('aborts the request on the wire and clears the cache and the mutation cache', () => {
    let signal: AbortSignal | undefined
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => { signal = init.signal ?? undefined; return new Promise<Response>(() => undefined) }))
    const queryClient = new QueryClient()
    queryClient.setQueryData(['space', 'w'], { channels: ['A private channel'] })
    void createPenfiiClient().me().catch(() => undefined)
    endUserSession(queryClient, { forget: false })
    expect(signal?.aborted).toBe(true)
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })

  it('sends no read once a sign-out was asked for, even for a query that is started or asked again meanwhile', async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }))
    vi.stubGlobal('fetch', fetchMock)
    const queryClient = new QueryClient()
    const api = createPenfiiClient()
    const options = { queryKey: ['me'], queryFn: () => api.me(), retry: false }
    const first = queryClient.fetchQuery(options).catch((caught: unknown) => caught)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    holdUserReads(queryClient)
    await first
    // A screen that asks again while the sign-out is on its way is held back, not answered with a 401 of its own session.
    const observer = new (await import('@tanstack/react-query')).QueryObserver(queryClient, { ...options, enabled: true })
    const unsubscribe = observer.subscribe(() => undefined)
    await queryClient.invalidateQueries({ queryKey: ['me'] })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    unsubscribe()
    // The sign-out answered: the same as before, the cache goes and reads are allowed again.
    endUserSession(queryClient, { forget: true, deferClear: true })
    completeUserSessionClear(queryClient)
    expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
  })

  it('keeps holding reads when the browser says it is online, until the sign-out has answered', async () => {
    const fetchMock = vi.fn(() => new Promise<Response>(() => undefined))
    vi.stubGlobal('fetch', fetchMock)
    const queryClient = new QueryClient()
    const options = { queryKey: ['me'], queryFn: () => createPenfiiClient().me(), retry: false }
    const observer = new QueryObserver(queryClient, options)
    const unsubscribeOnline = onlineManager.subscribe(() => undefined)
    holdUserReads(queryClient)
    window.dispatchEvent(new Event('online'))
    expect(onlineManager.isOnline()).toBe(false)
    const unsubscribe = observer.subscribe(() => undefined)
    await queryClient.invalidateQueries({ queryKey: ['me'] })
    expect(fetchMock).not.toHaveBeenCalled()
    // The sign-out answered and the person was taken away: reads are allowed again, and a later offline/online works as usual.
    endUserSession(queryClient, { forget: true, deferClear: true })
    window.dispatchEvent(new Event('online'))
    expect(onlineManager.isOnline()).toBe(false)
    completeUserSessionClear(queryClient)
    expect(onlineManager.isOnline()).toBe(true)
    window.dispatchEvent(new Event('offline'))
    expect(onlineManager.isOnline()).toBe(false)
    window.dispatchEvent(new Event('online'))
    expect(onlineManager.isOnline()).toBe(true)
    unsubscribe()
    unsubscribeOnline()
  })

  it('stops every live socket when a sign-out is asked for, so none reconnects or checks the session meanwhile', () => {
    const closed: number[] = []
    class FakeSocket {
      static count = 0
      readonly id = FakeSocket.count++
      onopen: unknown = null
      onmessage: unknown = null
      onclose: (() => void) | null = null
      send() {}
      close() { closed.push(this.id) }
    }
    vi.stubGlobal('WebSocket', FakeSocket)
    vi.useFakeTimers()
    try {
      const probe = vi.fn()
      openLiveSocket({ path: () => '/v1/ws/user', onFrame: () => undefined, probe })
      vi.advanceTimersByTime(1)
      expect(FakeSocket.count).toBe(1)
      holdUserReads(new QueryClient())
      expect(closed).toEqual([0])
      vi.advanceTimersByTime(60_000)
      expect(FakeSocket.count).toBe(1)
      expect(probe).not.toHaveBeenCalled()
      completeUserSessionClear(new QueryClient())
    } finally {
      vi.useRealTimers()
    }
  })

  it('can leave the cache standing until the person has been taken away, and then empties it', () => {
    vi.useFakeTimers()
    try {
      const queryClient = new QueryClient()
      queryClient.setQueryData(['space', 'w'], { channels: ['A private channel'] })
      const before = getAuthEpoch()
      endUserSession(queryClient, { forget: true, deferClear: true })
      // The session is over at once (requests are aborted, answers refused); only the cache waits.
      expect(getAuthEpoch()).toBe(before + 1)
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1)
      completeUserSessionClear(queryClient)
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
      // Nothing is pending any more: a later call changes nothing.
      queryClient.setQueryData(['space', 'x'], 1)
      completeUserSessionClear(queryClient)
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('empties a deferred cache by itself when the sign-in page is never shown', () => {
    vi.useFakeTimers()
    try {
      const queryClient = new QueryClient()
      queryClient.setQueryData(['space', 'w'], 1)
      endUserSession(queryClient, { forget: false, deferClear: true })
      vi.advanceTimersByTime(3000)
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let the timer of a finished sign-out empty the cache of the next one early', () => {
    vi.useFakeTimers()
    try {
      const first = new QueryClient()
      endUserSession(first, { forget: false, deferClear: true })
      vi.advanceTimersByTime(2000)
      completeUserSessionClear(first)
      const second = new QueryClient()
      second.setQueryData(['space', 'w'], 1)
      endUserSession(second, { forget: false, deferClear: true })
      // The first timer would fire here (3000 ms after the first call); the second one is due at 5000 ms.
      vi.advanceTimersByTime(1500)
      expect(second.getQueryCache().getAll()).toHaveLength(1)
      vi.advanceTimersByTime(1500)
      expect(second.getQueryCache().getAll()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the person\'s saved state when only the session expired, and drops it on sign out', () => {
    localStorage.setItem('penfii.doc.newDraft.v1:u-a:w', '{"title":"x"}')
    localStorage.setItem('penfii.theme', 'dark')
    endUserSession(new QueryClient(), { forget: false })
    expect(localStorage.getItem('penfii.doc.newDraft.v1:u-a:w')).not.toBeNull()
    endUserSession(new QueryClient(), { forget: true })
    expect(localStorage.getItem('penfii.doc.newDraft.v1:u-a:w')).toBeNull()
    expect(localStorage.getItem('penfii.theme')).toBe('dark')
  })

  it('drops the earlier person\'s saved state when someone else signs in, and keeps the device settings', () => {
    adoptUser('u-a')
    localStorage.setItem('penfii.ticketSeen.t1', 'x')
    sessionStorage.setItem('penfii.pendingDm', '[{"id":"u-x","displayName":"X"}]')
    localStorage.setItem('penfii.locale', 'en')
    expect(adoptUser('u-a')).toBe(false)
    expect(localStorage.getItem('penfii.ticketSeen.t1')).not.toBeNull()
    expect(adoptUser('u-b')).toBe(true)
    expect(localStorage.getItem('penfii.ticketSeen.t1')).toBeNull()
    expect(sessionStorage.getItem('penfii.pendingDm')).toBeNull()
    expect(localStorage.getItem('penfii.locale')).toBe('en')
    expect(lastUserId()).toBe('u-b')
  })

  it('keeps the text sizes and density across signing out and across people, unlike the chat settings (PFI-352)', () => {
    for (const key of ['penfii.display.ui', 'penfii.display.content', 'penfii.display.density']) localStorage.setItem(key, 'large')
    localStorage.setItem('penfii.chat.density', 'compact')
    adoptUser('u-a')
    endUserSession(new QueryClient(), { forget: true })
    adoptUser('u-b')
    expect(localStorage.getItem('penfii.display.ui')).toBe('large')
    expect(localStorage.getItem('penfii.display.content')).toBe('large')
    expect(localStorage.getItem('penfii.display.density')).toBe('large')
    expect(localStorage.getItem('penfii.chat.density')).toBeNull()
  })

  it('keeps what the sign-in page remembers across signing out and across people (FEA-181)', () => {
    localStorage.setItem('penfii.login.email', 'kept@example.test')
    localStorage.setItem('penfii.login.method', 'google')
    localStorage.setItem('penfii.login.keepSignedIn', '1')
    sessionStorage.setItem('penfii.login.pending', '{"provider":"google","at":1}')
    localStorage.setItem('penfii.draft.x', 'a person\'s draft')
    adoptUser('u-a')
    endUserSession(new QueryClient(), { forget: true })
    expect(localStorage.getItem('penfii.login.email')).toBe('kept@example.test')
    expect(localStorage.getItem('penfii.login.method')).toBe('google')
    expect(localStorage.getItem('penfii.login.keepSignedIn')).toBe('1')
    expect(sessionStorage.getItem('penfii.login.pending')).not.toBeNull()
    expect(localStorage.getItem('penfii.draft.x')).toBeNull()
    adoptUser('u-a')
    adoptUser('u-b')
    expect(localStorage.getItem('penfii.login.email')).toBe('kept@example.test')
  })

  it('drops the highlighted code blocks when the session ends, however it ends, and when someone else signs in', () => {
    const key = 'github-light\0typescript\0const secret = 1'
    const keep = () => storeHighlight(key, [[{ text: 'const secret = 1' }]], highlightGeneration())
    for (const forget of [false, true]) {
      keep()
      endUserSession(new QueryClient(), { forget })
      expect(readHighlight(key)).toBeUndefined()
    }
    adoptUser('u-a')
    keep()
    adoptUser('u-a')
    expect(readHighlight(key)).toBeDefined()
    adoptUser('u-b')
    expect(readHighlight(key)).toBeUndefined()
  })

  it('purges every key that is not a device setting', () => {
    localStorage.setItem('penfii.work.view.p', 'v')
    localStorage.setItem('penfii.contextNavWidth', '300')
    localStorage.setItem('other.app', 'keep')
    purgeUserStorage()
    expect(localStorage.getItem('penfii.work.view.p')).toBeNull()
    expect(localStorage.getItem('penfii.contextNavWidth')).toBe('300')
    expect(localStorage.getItem('other.app')).toBe('keep')
  })
})

describe('the way back after signing in', () => {
  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  it('returns the same person to where they were and gives another person the fallback', () => {
    adoptUser('u-a')
    rememberReturn('/w/w1/c/private-room')
    expect(peekReturn()).toBe('/w/w1/c/private-room')
    expect(takeReturn('/', 'u-b')).toBe('/')
    expect(peekReturn()).toBeUndefined()
    rememberReturn('/w/w1/inbox')
    expect(takeReturn('/', 'u-a')).toBe('/w/w1/inbox')
  })

  it('keeps an invitation link for whoever opens it, and never an address outside the app', () => {
    rememberReturn('/invite/abc')
    expect(takeReturn('/', 'u-z')).toBe('/invite/abc')
    sessionStorage.setItem('penfii.afterLogin', '//evil.example/x')
    expect(peekReturn()).toBeUndefined()
    dropReturn()
  })
})
