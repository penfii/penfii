import { ApiError } from '@penfii/api-client'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ search: vi.fn(), getSpace: vi.fn(), getProjectWorkflow: vi.fn(), listFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SearchPage } from './SearchPage'
import { renderWithProviders } from '../../test/renderWithProviders'

let go: (delta: number) => void = () => undefined
function Elsewhere() {
  const navigate = useNavigate()
  go = (delta) => void navigate(delta)
  return <p>{useLocation().pathname}</p>
}
function Pages() {
  const navigate = useNavigate()
  go = (delta) => void navigate(delta)
  return useLocation().pathname.endsWith('/search') ? <SearchPage /> : <Elsewhere />
}
const mount = (route: string) => renderWithProviders(<Pages />, { route, path: '/w/:workspaceId/*' })
const ok = (results: unknown[] = [], nextCursor: string | null = null) => ({ results, nextCursor, status: { ready: true, stale: false, unavailableKinds: [] } })
const hit = (kind: string, id: string, extra: Record<string, unknown> = {}) => ({ kind, id, title: 'Minutes', subtitle: null, snippet: [], createdAt: '2025-03-02T10:00:00Z', fields: {}, ...extra })
const doc = (id: string, projectId: string | null, updatedAt: string) => hit('doc', id, { subtitle: 'Kim', fields: { projectId, authorName: 'Kim', updatedAt } })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Payments', ticketPrefix: 'PAY', teamIds: [], participating: true }], channels: [], dms: [] })
  api.listFavorites.mockResolvedValue([])
})
afterEach(cleanup)

const row = (id: string) => document.querySelector<HTMLElement>(`[data-result="${id}"]`)!
const meta = (id: string) => row(id).querySelector('.search-meta')?.textContent

describe('PFI-362: a result says where, who and when', () => {
  it('tells two Docs of one name apart, and names every kind in words', async () => {
    api.search.mockResolvedValue(ok([
      doc('a', 'p', '2025-03-04T10:00:00Z'),
      doc('b', null, '2025-03-09T10:00:00Z'),
      doc('c', 'unknown', '2025-03-09T10:00:00Z'),
      hit('message', 'm', { title: 'Han', subtitle: 'billing', fields: { conversationId: 'c1', conversationKind: 'CHANNEL' } }),
      hit('message', 'd', { title: 'Park', fields: { conversationId: 'c2', conversationKind: 'DM' } }),
      hit('ticket', 't', { subtitle: 'PAY-51 · Payments', fields: { projectId: 'p' } }),
      hit('space', 's', { subtitle: 'project', createdAt: null, fields: { spaceKind: 'PROJECT' } }),
      hit('view', 'v', { subtitle: 'PERSONAL', fields: { targetKind: 'PROJECT', projectId: 'p' } }),
    ]))
    mount('/w/w/search?q=minutes')
    await waitFor(() => expect(row('doc:a')).toBeTruthy())
    await waitFor(() => expect(meta('doc:a')).toBe('Payments · Kim · Updated Mar 4, 2025'))
    expect(meta('doc:b')).toBe('Workspace document · Kim · Updated Mar 9, 2025')
    // A Project that is not among those read is left out, not guessed.
    expect(meta('doc:c')).toBe('Kim · Updated Mar 9, 2025')
    expect(meta('message:m')).toMatch(/^#billing · Mar 2, 2025/)
    expect(meta('message:d')).toMatch(/^DM · /)
    expect(meta('ticket:t')).toBe('PAY-51 · Payments · Created Mar 2, 2025')
    expect(row('space:s').querySelector('.search-meta')).toBeNull()
    expect(within(row('space:s')).queryByText(/^project$/)).toBeNull()
    expect(meta('view:v')).toBe('Only me')
    expect(screen.getByText('All · Results: 8')).toBeTruthy()
  })

  it('names who a DM is with and where a file opens (PFI-331)', async () => {
    const file = (id: string, fields: Record<string, unknown>) => hit('file', id, { subtitle: 'Kim', fields })
    api.search.mockResolvedValue(ok([
      hit('message', 'd', { title: 'Park', fields: { conversationId: 'c2', conversationKind: 'DM', dmWith: ['Park', 'Yoon'] } }),
      file('c', { conversationKind: 'CHANNEL', placeName: 'billing' }),
      file('m', { conversationKind: 'DM', placeName: null, dmWith: ['Park'] }),
      file('t', { placeName: 'PAY-51 Refunds' }),
      file('n', {}),
    ]))
    mount('/w/w/search?q=minutes')
    await waitFor(() => expect(row('file:n')).toBeTruthy())
    expect(meta('message:d')).toMatch(/^Park, Yoon · /)
    expect(meta('file:c')).toBe('Kim · Mar 2, 2025 · #billing')
    expect(meta('file:m')).toBe('Kim · Mar 2, 2025 · Park')
    expect(meta('file:t')).toBe('Kim · Mar 2, 2025 · PAY-51 Refunds')
    expect(meta('file:n')).toBe('Kim · Mar 2, 2025')
  })

  it('does not say "no results" for an empty page with more behind it', async () => {
    api.search.mockResolvedValue(ok([], 'next'))
    mount('/w/w/search?q=x')
    expect(await screen.findByRole('button', { name: 'Load more' })).toBeTruthy()
    expect(screen.queryByText('No results.')).toBeNull()
  })

  it('gives the focus back to the opened row after Back, and does not take it into the box', async () => {
    api.search.mockResolvedValue(ok([doc('a', 'p', '2025-03-04T10:00:00Z'), doc('b', null, '2025-03-04T10:00:00Z')]))
    mount('/w/w/search?q=minutes')
    await waitFor(() => expect(row('doc:b')).toBeTruthy())
    expect(document.activeElement).not.toBe(screen.getByRole('textbox', { name: /^Words and filters/ }))
    fireEvent.click(row('doc:b').querySelector('a')!)
    await screen.findByText('/w/w/docs')
    act(() => go(-1))
    await waitFor(() => expect(document.activeElement).toBe(row('doc:b').querySelector('a')))
  })

  it('takes the box when there is nothing to search yet', async () => {
    mount('/w/w/search')
    expect(document.activeElement).toBe(await screen.findByRole('textbox', { name: /^Words and filters/ }))
  })
})

describe('what the first round of use found', () => {
  it('draws no snippet line that only repeats the heading', async () => {
    api.search.mockResolvedValue(ok([
      hit('ticket', 'same', { title: 'Pay the invoice', snippet: [{ text: 'Pay the ', hit: false }, { text: 'invoice', hit: true }] }),
      hit('ticket', 'more', { title: 'Pay the invoice', snippet: [{ text: 'the invoice is late', hit: false }] }),
    ]))
    mount('/w/w/search?q=invoice')
    await waitFor(() => expect(row('ticket:same')).toBeTruthy())
    expect(row('ticket:same').querySelector('.search-snippet')).toBeNull()
    expect(row('ticket:more').querySelector('.search-snippet')?.textContent).toBe('the invoice is late')
  })

  it('tells channels of one name apart where a filter fits several', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Payments', ticketPrefix: 'PAY', teamIds: [], participating: true }], dms: [], channels: [
      { id: 'c1', name: 'hello', visibility: 'PUBLIC', projectId: null, conversationId: 'v1', unreadCount: 0, teamId: null },
      { id: 'c2', name: 'hello', visibility: 'PRIVATE', projectId: 'p', conversationId: 'v2', unreadCount: 0, teamId: null },
    ] })
    api.search.mockRejectedValue(new ApiError(400, 'ambiguous_filter', 'more than one match', { token: 'in:hello', candidates: [{ id: 'c1', name: 'hello' }, { id: 'c2', name: 'hello' }] }))
    mount('/w/w/search?q=in%3Ahello')
    expect(await screen.findByRole('button', { name: '# hello' })).toBeTruthy()
    expect(await screen.findByRole('button', { name: '🔒 hello · Payments' })).toBeTruthy()
  })
})
