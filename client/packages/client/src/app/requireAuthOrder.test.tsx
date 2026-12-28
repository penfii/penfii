import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api', () => ({ api: {} }))

import { I18nProvider } from '../i18n/I18nProvider'
import { outboundTarget, useOutboundMessage } from '../modules/conversations/useOutboundMessage'
import { queryKeys } from '../data/queryKeys'
import { RequireAuth } from './RequireAuth'
import { adoptedUser, adoptUser, endUserSession, KEPT_SENDS_PREFIX } from './userBoundary'

// UI-3 O-1: a signed-in screen's first render comes after the person is taken on, also when they sign in again without
// a reload, so it sees what they kept and nothing of somebody else.
afterEach(() => {
  cleanup()
  endUserSession(new QueryClient(), { forget: true })
  sessionStorage.clear()
  localStorage.clear()
})

/** What the screen saw each time it rendered. */
const seen: Array<string | null> = []
function Screen({ userId }: { userId: string }) {
  const text = useOutboundMessage(outboundTarget(userId, 'w', 'c', null)).attempt?.text ?? null
  seen.push(text ?? localStorage.getItem('penfii.ticketDraft.v1:me'))
  return <p>{text ?? 'nothing kept'}</p>
}

/** The session ends by itself, then somebody signs in on the page: the signed-in screens mount anew. */
function signInAfterAnEnd(userId: string) {
  adoptUser('me')
  sessionStorage.setItem(`${KEPT_SENDS_PREFIX}me`, JSON.stringify([{ target: outboundTarget('me', 'w', 'c', null), text: 'not sent', idempotencyKey: 'k', keys: [], fileIds: [] }]))
  localStorage.setItem('penfii.ticketDraft.v1:me', 'my draft')
  act(() => endUserSession(new QueryClient(), { forget: false }))
  seen.length = 0
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(queryKeys.me, { id: userId })
  render(<QueryClientProvider client={client}><I18nProvider><MemoryRouter><RequireAuth><Screen userId={userId} /></RequireAuth></MemoryRouter></I18nProvider></QueryClientProvider>)
}

describe('signing in again on the page', () => {
  it('shows the same person what they kept from the first render on', () => {
    signInAfterAnEnd('me')
    expect(screen.getByText('not sent')).toBeTruthy()
    expect(seen[0]).toBe('not sent')
  })

  it('never lets another person\'s screen see what was kept', () => {
    signInAfterAnEnd('other')
    expect(screen.getByText('nothing kept')).toBeTruthy()
    expect(seen.every((value) => value === null)).toBe(true)
  })
})

describe('a gate that stays mounted across the end of a session', () => {
  it('takes the same person on again', async () => {
    adoptUser('me')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    client.setQueryData(queryKeys.me, { id: 'me' })
    const tree = () => <QueryClientProvider client={client}><I18nProvider><MemoryRouter><RequireAuth><p>screen</p></RequireAuth></MemoryRouter></I18nProvider></QueryClientProvider>
    const view = render(tree())
    act(() => endUserSession(client, { forget: false }))
    view.rerender(tree())
    await act(async () => { await Promise.resolve() })
    act(() => { client.setQueryData(queryKeys.me, { id: 'me' }) })
    view.rerender(tree())
    await screen.findByText('screen')
    expect(adoptedUser()).toBe('me')
  })
})
