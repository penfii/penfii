import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn(), logout: vi.fn(), login: vi.fn(), authOptions: vi.fn(), serverInfo: vi.fn(), listPushSubscriptions: vi.fn(), unsubscribePush: vi.fn(), subscribePush: vi.fn(), getPushPublicKey: vi.fn(), previewInvitation: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { adoptUser, completeUserSessionClear, endUserSession, sessionIsOver, startPushOwner } from '../../app/userBoundary'
import { ApiError } from '@penfii/api-client'
import { I18nProvider } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { fakePush, removeFakePush } from '../../test/fakePush'
import { InviteForm } from '../identity/InviteForm'
import { LoginForm } from '../identity/LoginForm'
import { LogoutButton } from '../identity/LogoutButton'

const MARKER = 'penfii.push.restore.a'
const row = (endpoint: string) => ({ id: 'd1', endpoint })
let client = new QueryClient()

/** A sign-in as the app sees it: a successful `me`, then the adoption `AuthBridge` does. */
async function signIn(userId: string, { adopt = true } = {}) {
  completeUserSessionClear(client)
  api.me.mockResolvedValue({ id: userId })
  await act(async () => { await client.fetchQuery({ ...queries.me(), staleTime: 0 }) })
  // `AuthBridge` adopts only an id it has not seen; a sign-in of the same person again must do without it.
  if (adopt) adoptUser(userId)
}

/** Who the app has recorded, as it stands now (the worker's copy is written afterwards). */
const recorded = () => (JSON.parse(localStorage.getItem('penfii.pushOwner') ?? '{}') as { user?: string | null }).user
/** A `me` request on its way, answered by the returned call. */
function meOnItsWay() {
  let answer: (me: unknown) => void = () => undefined
  api.me.mockReturnValue(new Promise((resolve) => { answer = resolve }))
  const read = (queries.me().queryFn as (context: { signal: AbortSignal }) => Promise<unknown>)({ signal: new AbortController().signal })
  return async (userId: string) => { answer({ id: userId }); await read }
}

function mount() {
  render(
    <QueryClientProvider client={client}><I18nProvider><MemoryRouter initialEntries={['/w/x']}>
      <Routes>
        <Route path="/w/x" element={<LogoutButton />} />
        <Route path="/login" element={<p>sign-in page</p>} />
      </Routes>
    </MemoryRouter></I18nProvider></QueryClientProvider>,
  )
}

const clickSignOut = () => fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
const signedOut = () => screen.findByText('sign-in page')

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  Object.values(api).forEach((fn) => fn.mockReset())
  api.logout.mockResolvedValue(undefined)
  api.listPushSubscriptions.mockResolvedValue([row('https://push.test/mine')])
  api.unsubscribePush.mockResolvedValue(undefined)
  api.subscribePush.mockResolvedValue({ id: 'd2' })
  api.getPushPublicKey.mockResolvedValue({ configured: true, publicKey: 'AQID' })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  completeUserSessionClear(client)
  // The next test is a page just loaded: nobody is signed in here. The invitation screen's sign-out ends in a reload, which
  // jsdom does not do, and other tests end signed in; the person they leave would keep the next one from being recorded.
  endUserSession(client, { forget: false })
  removeFakePush()
})

describe('push on a shared browser (PFI-237)', () => {
  it.each([
    ['answers', () => Promise.resolve(), true],
    ['is refused', () => Promise.reject(new Error('500')), false],
  ] as const)('when the sign-out %s: ends the subscription, takes down what is shown and removes the row', async (_name, outcome, restorable) => {
    const browser = fakePush()
    await signIn('a')
    api.logout.mockImplementation(outcome)
    mount()
    clickSignOut()
    await signedOut()
    expect(browser.subscription).toBeNull()
    // Closed after the subscription ended: a push that arrived in between would otherwise stay.
    expect(browser.log).toEqual(['unsubscribe', 'close'])
    expect(api.unsubscribePush).toHaveBeenCalledWith('d1')
    expect(browser.owner()).toBeNull()
    expect(localStorage.getItem(MARKER) !== null).toBe(restorable)
    expect(api.logout).toHaveBeenCalledTimes(1)
  })

  it('does the same when the invitation screen switches accounts', async () => {
    const browser = fakePush()
    await signIn('a')
    api.me.mockResolvedValue({ id: 'a', email: 'a@x', displayName: 'A' })
    await act(async () => { await client.fetchQuery({ ...queries.me(), staleTime: 0 }) })
    api.previewInvitation.mockResolvedValue({ email: 'other@x', workspaceName: 'W', accountExists: false })
    render(<QueryClientProvider client={client}><I18nProvider><MemoryRouter><InviteForm token="t" /></MemoryRouter></I18nProvider></QueryClientProvider>)
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out and try again' }))
    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    expect(browser.log).toEqual(['unsubscribe', 'close'])
    expect(browser.owner()).toBeNull()
  })

  it('cleans up before a sign-out that never answers, and leaves nothing to restore', async () => {
    const browser = fakePush()
    await signIn('a')
    api.logout.mockReturnValue(new Promise(() => undefined))
    mount()
    clickSignOut()
    await waitFor(() => expect(api.logout).toHaveBeenCalled())
    expect(browser.log).toEqual(['unsubscribe', 'close'])
    expect(browser.owner()).toBeNull()
    expect(localStorage.getItem(MARKER)).toBeNull()
  })

  it('waits at most three seconds for a browser that does not unsubscribe', async () => {
    const browser = fakePush()
    await signIn('a')
    let release: () => void = () => undefined
    browser.beforeUnsubscribe = new Promise((resolve) => { release = resolve })
    mount()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    clickSignOut()
    await act(async () => { await vi.advanceTimersByTimeAsync(2_999) })
    expect(api.logout).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(api.logout).toHaveBeenCalledTimes(1)
    // Let go, or the push lock stays held for the tests after this one.
    vi.useRealTimers()
    release()
    await signedOut()
  })

  it('sends the sign-out at once, and only once, when the page goes during the clean-up', async () => {
    const browser = fakePush()
    await signIn('a')
    let release: () => void = () => undefined
    browser.beforeUnsubscribe = new Promise((resolve) => { release = resolve })
    mount()
    clickSignOut()
    await act(async () => { await Promise.resolve() })
    expect(api.logout).not.toHaveBeenCalled()
    window.dispatchEvent(new Event('pagehide'))
    expect(api.logout.mock.calls).toEqual([[{ keepalive: true }]])
    release()
    await signedOut()
    expect(api.logout).toHaveBeenCalledTimes(1)
  })

  it('never asks the push manager while the permission was not given', async () => {
    const browser = fakePush({ permission: 'default' })
    await signIn('a')
    mount()
    clickSignOut()
    await signedOut()
    expect(browser.calls).toBe(0)
    expect(api.listPushSubscriptions).not.toHaveBeenCalled()
  })

  it('after signing in again in the same tab: records the person, restores push once, and asks before leaving again', async () => {
    const browser = fakePush()
    await signIn('a')
    mount()
    clickSignOut()
    await signedOut()
    api.subscribePush.mockClear()
    expect(sessionIsOver()).toBe(true)
    api.listPushSubscriptions.mockResolvedValue([])
    await signIn('a', { adopt: false })
    await waitFor(() => expect(browser.owner()).toBe('a'))
    expect(sessionIsOver()).toBe(false)
    await waitFor(() => expect(api.subscribePush).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(localStorage.getItem(MARKER)).toBeNull())
    expect(browser.subscription?.endpoint).toBe('https://push.test/new')
  })

  it('restores nothing for another person, and keeps the mark for the one who had push', async () => {
    const browser = fakePush()
    await signIn('a')
    mount()
    clickSignOut()
    await signedOut()
    api.subscribePush.mockClear()
    await signIn('b')
    await waitFor(() => expect(browser.owner()).toBe('b'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(api.subscribePush).not.toHaveBeenCalled()
    expect(browser.subscription).toBeNull()
    expect(localStorage.getItem(MARKER)).not.toBeNull()
  })

  it('ends a subscription that is not the signed-in person’s, also when nobody signed out', async () => {
    const browser = fakePush({ endpoint: 'https://push.test/theirs' })
    await signIn('b')
    await waitFor(() => expect(browser.log).toEqual(['unsubscribe', 'close']))
  })

  it('leaves the subscription when the list cannot be read and there was no record', async () => {
    const browser = fakePush()
    api.listPushSubscriptions.mockRejectedValue(new Error('offline'))
    await signIn('a')
    await waitFor(() => expect(api.listPushSubscriptions).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(browser.subscription).not.toBeNull()
  })

  it('with every removal failing, still records nobody and then the next person', async () => {
    const browser = fakePush()
    await signIn('a')
    browser.unsubscribeFails = true
    api.listPushSubscriptions.mockRejectedValue(new Error('offline'))
    api.unsubscribePush.mockRejectedValue(new Error('offline'))
    mount()
    clickSignOut()
    await signedOut()
    await waitFor(() => expect(browser.owner()).toBeNull())
    await signIn('b')
    await waitFor(() => expect(browser.owner()).toBe('b'))
  })

  it('does not let a `me` answer from before the sign-out record the person again', async () => {
    const browser = fakePush({ endpoint: null })
    await signIn('a')
    let answer: (me: unknown) => void = () => undefined
    api.me.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const read = (queries.me().queryFn as (context: { signal: AbortSignal }) => Promise<unknown>)({ signal: new AbortController().signal })
    mount()
    clickSignOut()
    await signedOut()
    answer({ id: 'a' })
    await read
    expect(browser.owner()).toBeNull()
  })

  it('drops an answer overtaken by a sign-out in a browser that had no record yet', async () => {
    fakePush({ endpoint: null })
    const answer = meOnItsWay()
    mount()
    clickSignOut()
    await signedOut()
    await answer('a')
    expect(recorded()).toBeNull()
  })

  it('goes on with an answer overtaken by the same person’s sign-in in another tab', async () => {
    fakePush({ endpoint: null })
    await signIn('a')
    mount()
    clickSignOut()
    await signedOut()
    const answer = meOnItsWay()
    // The other tab's sign-in, while this answer is on its way.
    localStorage.removeItem('penfii.signedOut')
    localStorage.setItem('penfii.pushOwner', JSON.stringify({ user: 'a', n: 'other-tab' }))
    completeUserSessionClear(client)
    await answer('a')
    expect(sessionIsOver()).toBe(false)
  })

  it('takes the mark of a sign-out away before it records the next person', async () => {
    fakePush({ endpoint: null })
    localStorage.setItem('penfii.signedOut', '1')
    const marks: (string | null)[] = []
    const set = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === 'penfii.pushOwner') marks.push(localStorage.getItem('penfii.signedOut'))
      set.call(this, key, value)
    })
    await signIn('b', { adopt: false })
    spy.mockRestore()
    expect(marks).toEqual([null])
  })

  it('does not record the person when another tab has signed out and this one has not heard', async () => {
    fakePush({ endpoint: null })
    await signIn('a')
    localStorage.setItem('penfii.signedOut', String(Date.now()))
    api.me.mockResolvedValue({ id: 'b' })
    await client.fetchQuery({ ...queries.me(), staleTime: 0 })
    expect(recorded()).toBe('a')
  })

  it('leaves the record as it was when the session only expires', async () => {
    const browser = fakePush()
    await signIn('a')
    expect(browser.owner()).toBe('a')
    api.me.mockRejectedValue(new Error('401'))
    await client.fetchQuery({ ...queries.me(), staleTime: 0 }).catch(() => undefined)
    expect(browser.owner()).toBe('a')
    expect(browser.subscription).not.toBeNull()
  })
})

describe('what this client did not do itself (PFI-237)', () => {
  let stop: () => void = () => undefined
  afterEach(() => stop())

  /** A sign-out in a tab of v0.7.1: it marks the sign-out and removes every `penfii.*` key it does not know. */
  function earlierVersionSignsOut() {
    localStorage.setItem('penfii.signedOut', '1')
    localStorage.removeItem('penfii.pushOwner')
  }
  const tellThisTab = () => window.dispatchEvent(new StorageEvent('storage', { key: 'penfii.signedOut', newValue: '1' }))

  it('records nobody when a tab of an earlier version signs out', async () => {
    const browser = fakePush()
    await signIn('a')
    stop = startPushOwner()
    earlierVersionSignsOut()
    tellThisTab()
    await waitFor(() => expect(browser.owner()).toBeNull())
  })

  it('records nobody at start when that happened while no tab of this version was open', async () => {
    const browser = fakePush()
    await signIn('a')
    earlierVersionSignsOut()
    stop = startPushOwner()
    await waitFor(() => expect(browser.owner()).toBeNull())
  })

  it('keeps the next person when they signed in before this tab heard of the sign-out', async () => {
    fakePush({ endpoint: null })
    await signIn('a')
    stop = startPushOwner()
    earlierVersionSignsOut()
    // B signs in, in another tab of this version, before the event is handled here.
    localStorage.removeItem('penfii.signedOut')
    localStorage.setItem('penfii.pushOwner', JSON.stringify({ user: 'b', n: 'other-tab' }))
    tellThisTab()
    expect(recorded()).toBe('b')
  })

  it('writes the worker’s copy again at start, should the last write have been lost', async () => {
    const browser = fakePush()
    await signIn('a')
    await waitFor(() => expect(browser.owner()).toBe('a'))
    // Signed out, and the window closed before the copy was written.
    localStorage.setItem('penfii.pushOwner', JSON.stringify({ user: null, n: 'lost' }))
    stop = startPushOwner()
    await waitFor(() => expect(browser.owner()).toBeNull())
  })
})

const PENDING = 'penfii.pendingLogout'
/** A session id of the server's shape. */
const sid = (name: string) => `00000000-0000-4000-8000-${[...name].map((c) => c.charCodeAt(0).toString(16)).join('').padStart(12, '0')}`
const marked = () => JSON.parse(localStorage.getItem(PENDING) ?? 'null') as { sessionId: string; restorePushFor: string | null } | null
const readMe = () => client.fetchQuery({ ...queries.me(), staleTime: 0, retry: false })

/** Signed in with a session the server has named. */
async function signInWithSession(userId: string) {
  completeUserSessionClear(client)
  api.me.mockResolvedValue({ id: userId, sessionId: sid(userId) })
  await act(async () => { await readMe() })
  adoptUser(userId)
}

describe('a sign-out that does not reach the server (PFI-254)', () => {
  it('is marked before it is sent, and the mark goes when it is answered', async () => {
    fakePush()
    await signInWithSession('a')
    let atSend: unknown
    api.logout.mockImplementation(async () => { atSend = marked() })
    mount()
    clickSignOut()
    await signedOut()
    expect(atSend).toEqual({ sessionId: sid('a'), restorePushFor: 'a' })
    await waitFor(() => expect(marked()).toBeNull())
  })

  it('keeps this browser signed out until it is sent again, naming its session', async () => {
    fakePush()
    await signInWithSession('a')
    api.logout.mockRejectedValue(new Error('offline'))
    mount()
    clickSignOut()
    await signedOut()
    expect(marked()).not.toBeNull()
    completeUserSessionClear(client)

    // Offline: neither the sign-out nor the private look at `me` gets an answer.
    api.me.mockRejectedValue(new Error('offline'))
    await expect(readMe()).rejects.toMatchObject({ status: 401 })
    expect(localStorage.getItem(MARKER)).toBeNull()

    api.logout.mockReset()
    api.logout.mockResolvedValue(undefined)
    api.me.mockRejectedValue(new ApiError(401, 'unauthenticated', 'unauthenticated'))
    const stop = startPushOwner()
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(marked()).toBeNull())
    stop()
    expect(api.logout).toHaveBeenCalledWith({ sessionId: sid('a') })
    // The wish to have push here is kept, as after a sign-out that worked.
    expect(localStorage.getItem(MARKER)).not.toBeNull()
  })

  it('is finished before a password sign-in is sent', async () => {
    localStorage.setItem(PENDING, JSON.stringify({ sessionId: sid('a'), restorePushFor: null }))
    let finish: () => void = () => undefined
    api.logout.mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
    api.login.mockReturnValue(new Promise(() => undefined))
    api.authOptions.mockResolvedValue({ providers: [], longSession: { enabled: false } })
    api.serverInfo.mockResolvedValue({ features: [] })
    render(<QueryClientProvider client={client}><I18nProvider><MemoryRouter><LoginForm /></MemoryRouter></I18nProvider></QueryClientProvider>)
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'b@x.test' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret-secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Log in' }))
    await waitFor(() => expect(api.logout).toHaveBeenCalledTimes(1))
    expect(api.login).not.toHaveBeenCalled()
    await act(async () => { finish() })
    await waitFor(() => expect(api.login).toHaveBeenCalledTimes(1))
  })

  it('registers the browser again for the same person who signs in again in this tab after an expiry, and for no one else', async () => {
    fakePush()
    await signIn('a')
    await waitFor(() => expect(api.subscribePush).toHaveBeenCalledTimes(1))
    endUserSession(client, { forget: false })
    await signIn('a', { adopt: false })
    await waitFor(() => expect(api.subscribePush).toHaveBeenCalledTimes(2))

    // Not the next person's: their list does not have it, so it is ended instead.
    api.listPushSubscriptions.mockResolvedValue([])
    endUserSession(client, { forget: false })
    api.subscribePush.mockClear()
    await signIn('b')
    await waitFor(() => expect(api.listPushSubscriptions).toHaveBeenCalled())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(api.subscribePush).not.toHaveBeenCalled()
  })
  it('names the session the browser holds now, also when another tab replaced it', async () => {
    fakePush()
    await signInWithSession('a')
    // Another tab signed the same person in again; this tab has not read `me` since, only its socket's probe or none.
    localStorage.setItem('penfii.sessionId', sid('b'))
    api.logout.mockRejectedValue(new Error('offline'))
    mount()
    clickSignOut()
    await signedOut()
    expect(marked()?.sessionId).toBe(sid('b'))
  })

  it.each([
    ['another session: the mark goes and the person is signed in', 'b', false],
    ['the marked session: stays signed out', 'a', true],
  ] as const)('when the server refuses to finish and `me` names %s', async (_name, held, stays) => {
    localStorage.setItem(PENDING, JSON.stringify({ sessionId: sid('a'), restorePushFor: null }))
    api.logout.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    api.me.mockResolvedValue({ id: 'a', sessionId: sid(held) })
    const answer = readMe()
    if (stays) await expect(answer).rejects.toMatchObject({ status: 401 })
    else await expect(answer).resolves.toMatchObject({ id: 'a' })
    expect(marked() !== null).toBe(stays)
  })

  it('takes a stored value that names no session for no mark', async () => {
    localStorage.setItem(PENDING, JSON.stringify({ sessionId: 'damaged', restorePushFor: null }))
    api.me.mockResolvedValue({ id: 'a' })
    await expect(readMe()).resolves.toMatchObject({ id: 'a' })
    expect(api.logout).not.toHaveBeenCalled()
  })

})
