import { act, cleanup, screen, waitFor } from '@testing-library/react'
import { QueryClient, type QueryKey } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { heldNetwork } from '../../test/heldNetwork'
import { queries } from '../../data/queries'
import { renderWithProviders } from '../../test/renderWithProviders'
import { ActivityTab } from './ActivityTab'
import { workQueries } from './queries'
import { viewsQuery } from './useWorkView'

beforeEach(() => { localStorage.setItem('penfii.locale', 'en-US'); vi.stubGlobal('fetch', vi.fn()) })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

describe('a read nothing waits for any more', () => {
  const read = (cache: QueryClient, options: object) => ('getNextPageParam' in options ? cache.fetchInfiniteQuery(options as never) : cache.fetchQuery(options as never)).then(() => 'read', () => 'cancelled')

  it.each<[string, { queryKey: QueryKey }]>([
    ['the activity of a Ticket', workQueries.activity('t1')],
    ['the history of a Ticket', workQueries.history('t1')],
    ['its mirrors', workQueries.mirrors('t1')],
    ['whether it may name its Doc', workQueries.docSource('d1', 'p1', undefined)],
    ['what a planning deletion removes', workQueries.planningDeletePreview('sprints', 's1')],
    ['the Views of a Project', viewsQuery({ kind: 'PROJECT', projectId: 'p1' } as never)],
    ['the Views of the Workspace', viewsQuery({ kind: 'WORKSPACE', workspaceId: 'w' } as never)],
    ['a Ticket by its key', workQueries.byKey('w', 'AB-1')],
    ['a key asked in one Workspace after another, and no other is asked', workQueries.link('AB-1', ['w1', 'w2'])],
  ])('is aborted: %s', async (_name, options) => {
    const sent = heldNetwork()
    const cache = client()
    const answer = read(cache, options)
    await waitFor(() => expect(sent).toHaveLength(1))
    await cache.cancelQueries({ queryKey: options.queryKey })
    expect(sent[0]!.signal.aborted).toBe(true)
    expect(await answer).toBe('cancelled')
    expect(sent).toHaveLength(1)
  })

  it('is aborted in each rule read of the count of rules a State deletion would touch', async () => {
    const sent = heldNetwork()
    const cache = client()
    const options = queries.workflowStateRules('w', 'p1', ['tr1'])
    const answer = read(cache, options)
    await waitFor(() => expect(sent).toHaveLength(1))
    sent[0]!.answer({ rules: [{ id: 'r1', state: 'ACTIVE' }, { id: 'r2', state: 'SUSPENDED' }] })
    await waitFor(() => expect(sent).toHaveLength(3))
    await cache.cancelQueries({ queryKey: options.queryKey })
    expect(sent.slice(1).map((request) => request.signal.aborted)).toEqual([true, true])
    expect(await answer).toBe('cancelled')
  })

  it('leaves what was read on screen and says nothing when a newer read takes its place', async () => {
    const sent = heldNetwork()
    const cache = client()
    renderWithProviders(<ActivityTab ticketId="t1" />, { route: '/', client: cache })
    const entry = { id: 'a1', ticketId: 't1', revisionNo: 1, activityKind: 'ticket.updated', actorUserId: 'u1', actorName: 'Mina', via: null, data: {}, changes: [], occurredAt: '2026-12-01T00:00:00Z' }
    await waitFor(() => expect(sent).toHaveLength(1))
    await act(async () => sent[0]!.answer({ items: [entry], nextCursor: null }))
    await screen.findByText(/Mina/)
    const key = workQueries.activity('t1').queryKey
    await act(async () => { void cache.invalidateQueries({ queryKey: key }) })
    await act(async () => { void cache.invalidateQueries({ queryKey: key }) })
    await waitFor(() => expect(sent).toHaveLength(3))
    expect([sent[1]!.signal.aborted, sent[2]!.signal.aborted]).toEqual([true, false])
    expect(screen.getByText(/Mina/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
