import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from '@penfii/api-client'
import { useSessionEnd } from './useSessionEnd'
import { useSignInGate } from '../modules/identity/useSignInGate'
import { adoptUser, completeUserSessionClear, holdUserReads } from './userBoundary'
import { sessionExpired, signedOutNotice, clearSessionExpired } from './sessionExpiry'
import { keptDrafts } from './keptDrafts'

function Bridge() {
  useSessionEnd()
  return null
}

/** The sign-in page's own decision: the form, or back into the app when the server still knows a session. */
function SignInPage() {
  const gate = useSignInGate()
  return <p>{gate.phase === 'form' ? 'sign-in page' : `gate: ${gate.phase}`}</p>
}

function mount(signIn = <p>sign-in page</p>) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/w/x/docs/d1']}>
        <Bridge />
        <Routes>
          <Route path="/w/x/docs/d1" element={<p>writing</p>} />
          <Route path="/login" element={signIn} />
          <Route path="/" element={<p>back in the app</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const DOC = 'penfii.doc.editDraft.v2:u1:d1:tabA'
const COMMENT = 'penfii.commentDraft.v2:u1:ticket:t1:tabB'

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  adoptUser('u1')
  localStorage.setItem(DOC, '{"v":2}')
  localStorage.setItem(COMMENT, '{"v":2}')
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  completeUserSessionClear(new QueryClient())
  clearSessionExpired()
})

/** What another tab of this browser does when the person signs out there: the marker, then the purge. */
function signOutInAnotherTab() {
  localStorage.setItem('penfii.signedOut', String(Date.now()))
  localStorage.removeItem(DOC)
  localStorage.removeItem(COMMENT)
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: 'penfii.signedOut', newValue: '1' }))
  })
}

describe('the end of a session in this tab (M53, M62)', () => {
  it('a sign-out in another tab ends this one at once: "signed out", nothing promised, nothing kept', async () => {
    mount()
    signOutInAnotherTab()
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(signedOutNotice()).toBe(true)
    expect(sessionExpired()).toBe(false)
    expect(keptDrafts()).toEqual({ docs: 0, tickets: 0, comments: 0, messages: 0, descriptions: 0, fields: 0 })
  })

  it('the sign-in page does not walk back in while the other tab\'s sign-out is still on its way to the server', async () => {
    // The server has not ended the session yet: asked now, it would still answer with the person.
    const fetched = vi.fn(() => Promise.resolve(new Response('{"id":"u1","displayName":"A"}', { status: 200, headers: { 'content-type': 'application/json' } })))
    vi.stubGlobal('fetch', fetched)
    mount(<SignInPage />)
    signOutInAnotherTab()
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(fetched).not.toHaveBeenCalled()
    expect(signedOutNotice()).toBe(true)
  })

  it('an expired session keeps the text and promises it', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"code":"unauthenticated","message":"x"}', { status: 401 }))))
    mount()
    await act(async () => { await createPenfiiClient().me().catch(() => undefined) })
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(sessionExpired()).toBe(true)
    expect(signedOutNotice()).toBe(false)
    expect(keptDrafts()).toEqual({ docs: 1, tickets: 0, comments: 1, messages: 0, descriptions: 0, fields: 0 })
  })

  it('a browser that never had a session is sent to the plain sign-in page, not told its session expired (PFI-177)', async () => {
    localStorage.removeItem('penfii.lastUserId')
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"code":"unauthenticated","message":"x"}', { status: 401 }))))
    mount()
    await act(async () => { await createPenfiiClient().me().catch(() => undefined) })
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(sessionExpired()).toBe(false)
    expect(signedOutNotice()).toBe(false)
  })

  it('a refused request after a sign-out elsewhere (no storage event seen) is a sign-out, not an expiry', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{"code":"unauthenticated","message":"x"}', { status: 401 }))))
    mount()
    localStorage.setItem('penfii.signedOut', '1')
    await act(async () => { await createPenfiiClient().me().catch(() => undefined) })
    expect(await screen.findByText('sign-in page')).toBeTruthy()
    expect(signedOutNotice()).toBe(true)
    expect(keptDrafts().docs + keptDrafts().comments).toBe(0)
  })
})

describe('the next person on this browser (M62)', () => {
  it('never sees text a tab wrote after the sign-out had cleared storage', () => {
    holdUserReads(new QueryClient())
    // A tab whose box kept its text as it closed, after the purge.
    localStorage.setItem('penfii.commentDraft.v2:u1:ticket:t9:tabC', '{"v":2}')
    localStorage.removeItem('penfii.lastUserId')
    adoptUser('u2')
    expect(keptDrafts()).toEqual({ docs: 0, tickets: 0, comments: 0, messages: 0, descriptions: 0, fields: 0 })
    expect(localStorage.getItem('penfii.signedOut')).toBeNull()
  })

  it('the same person after an expiry finds their text', () => {
    adoptUser('u1')
    expect(keptDrafts()).toEqual({ docs: 1, tickets: 0, comments: 1, messages: 0, descriptions: 0, fields: 0 })
  })
})

describe('another person signs in in another tab (PFI-201)', () => {
  const signIn = (before: string | null, userId: string) => {
    localStorage.setItem('penfii.lastUserId', userId)
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'penfii.lastUserId', oldValue: before, newValue: userId }))
    })
  }

  it('leaves the earlier person’s screen for the sign-in page, which takes the tab on', () => {
    mount()
    expect(screen.getByText('writing')).toBeTruthy()
    signIn('u1', 'u2')
    expect(screen.getByText('sign-in page')).toBeTruthy()
    expect(sessionExpired()).toBe(true)
    // The new person's kept text is theirs: nothing is purged from here.
    expect(localStorage.getItem('penfii.lastUserId')).toBe('u2')
  })

  it('does nothing when the same person signs in again', () => {
    mount()
    signIn('u1', 'u1')
    expect(screen.getByText('writing')).toBeTruthy()
  })
})
