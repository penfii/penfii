import { cleanup, waitFor } from '@testing-library/react'
import { QueryClient, type QueryKey } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { heldNetwork } from '../../test/heldNetwork'
import { docQueries } from './queries'

beforeEach(() => vi.stubGlobal('fetch', vi.fn()))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('a paged read of Docs nothing waits for any more', () => {
  it.each<[string, { queryKey: QueryKey }]>([
    ['the activity list', docQueries.activityFeed('w', null, null)],
    ['what refers to a Doc', docQueries.backrefs('d1', 'DOC')],
    ['the Versions of a Doc', docQueries.versions('d1')],
    ['the Docs that name a Ticket', docQueries.ticketReferences('t1')],
  ])('is aborted: %s', async (_name, options) => {
    const sent = heldNetwork()
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const answer = cache.fetchInfiniteQuery(options as never).then(() => 'read', () => 'cancelled')
    await waitFor(() => expect(sent).toHaveLength(1))
    await cache.cancelQueries({ queryKey: options.queryKey })
    expect(sent[0]!.signal.aborted).toBe(true)
    expect(await answer).toBe('cancelled')
  })

  it('is aborted on a page the activity list follows an empty one to', async () => {
    const sent = heldNetwork()
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const options = docQueries.activityFeed('w', null, null)
    const answer = cache.fetchInfiniteQuery(options).then(() => 'read', () => 'cancelled')
    await waitFor(() => expect(sent).toHaveLength(1))
    sent[0]!.answer({ items: [], nextCursor: 'next' })
    await waitFor(() => expect(sent).toHaveLength(2))
    await cache.cancelQueries({ queryKey: options.queryKey })
    expect(sent[1]!.signal.aborted).toBe(true)
    expect(await answer).toBe('cancelled')
  })
})
