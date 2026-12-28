import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { onlineManager, QueryObserver } from '@tanstack/react-query'
import { createQueryClient } from '../../data/queryClient'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { useMentionSearch } from './useMentionSearch'

const api = vi.hoisted(() => ({ getChannelMembers: vi.fn(), searchDirectory: vi.fn() }))
vi.mock('../../api', () => ({ api }))

const member = { userId: 'u2', displayName: 'Bob', role: 'MEMBER' as const, joinedAt: '2026-11-04T00:00:00Z' }
afterEach(() => { cleanup(); vi.clearAllMocks() })

/** A hook over a member list that was read once and is marked out of date since. */
async function outdated() {
  api.getChannelMembers.mockResolvedValue([member])
  const client = createQueryClient()
  await client.fetchQuery(queries.channelMembers('ch'))
  await client.invalidateQueries({ queryKey: queryKeys.channelMembers('ch') })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, search: renderHook(() => useMentionSearch('w', { kind: 'channel', channelId: 'ch' }, 'u1'), { wrapper }).result.current }
}

describe('who @ offers after the person\'s rights changed (PFI-241)', () => {
  it('asks the outdated member list again and offers its current people', async () => {
    const { search } = await outdated()
    api.getChannelMembers.mockResolvedValue([{ ...member, userId: 'u3', displayName: 'Carol' }])
    expect((await search('')).map((c) => c.name)).toEqual(['Carol'])
  })

  it('offers nobody when the list is refused', async () => {
    const { search } = await outdated()
    api.getChannelMembers.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    expect(await search('')).toEqual([])
    expect(await search('bo')).toEqual([])
    expect(api.searchDirectory).not.toHaveBeenCalled()
  })

  it('serves the list held after a passing failure', async () => {
    const { search } = await outdated()
    api.getChannelMembers.mockRejectedValue(new ApiError(503, 'unavailable', 'x'))
    expect((await search('')).map((c) => c.name)).toEqual(['Bob'])
  })
})

describe('who @ offers while the list cannot be read for a passing reason (PFI-241)', () => {
  afterEach(() => onlineManager.setOnline(true))

  it('offline answers at once with the list held', async () => {
    const { search } = await outdated()
    onlineManager.setOnline(false)
    api.getChannelMembers.mockRejectedValue(new TypeError('offline'))
    expect((await search('')).map((c) => c.name)).toEqual(['Bob'])
  })

  it('does not wait for a read that already waits for the network', async () => {
    const { search, client } = await outdated()
    onlineManager.setOnline(false)
    const stop = new QueryObserver(client, queries.channelMembers('ch')).subscribe(() => undefined)
    void client.invalidateQueries({ queryKey: queryKeys.channelMembers('ch') })
    expect(client.getQueryState(queryKeys.channelMembers('ch'))?.fetchStatus).toBe('paused')
    expect((await search('')).map((c) => c.name)).toEqual(['Bob'])
    stop()
  })
})
