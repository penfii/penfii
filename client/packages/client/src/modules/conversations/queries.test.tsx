import { cleanup, waitFor } from '@testing-library/react'
import { QueryClient, type QueryKey } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { heldNetwork } from '../../test/heldNetwork'
import { conversationQueries } from './queries'

beforeEach(() => vi.stubGlobal('fetch', vi.fn()))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('a conversation read nothing waits for any more', () => {
  it.each<[string, { queryKey: QueryKey }]>([
    ['the webhooks of a channel', conversationQueries.webhooks('c1')],
    ['the kept text of a composer', conversationQueries.keptComposerText('c1')],
  ])('is aborted: %s', async (_name, options) => {
    const sent = heldNetwork()
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const answer = cache.fetchQuery(options as never).then(() => 'read', () => 'cancelled')
    await waitFor(() => expect(sent).toHaveLength(1))
    await cache.cancelQueries({ queryKey: options.queryKey })
    expect(sent[0]!.signal.aborted).toBe(true)
    expect(await answer).toBe('cancelled')
  })
})
