import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { queryKeys } from '../../data/queryKeys'
import { clearProjectGone, settleProjectStop } from './projectGone'

// A Project whose live feed ends with "not found" (PFI-178): another session moved it to the trash. Its own reads must not be made
// before the Space has said whether it is still listed.
const clients: QueryClient[] = []
afterEach(() => {
  for (const client of clients.splice(0)) client.clear()
  clearProjectGone('p1')
})

function setup(spaceProjects: () => Array<{ id: string }>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
  clients.push(client)
  const reads: Record<'board' | 'labels' | 'members' | 'views' | 'space', Mock> = { board: vi.fn(), labels: vi.fn(), members: vi.fn(), views: vi.fn(), space: vi.fn() }
  const observe = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => {
    const observer = new QueryObserver(client, { queryKey, queryFn })
    const stop = observer.subscribe(() => undefined)
    return stop
  }
  const answer = (read: Mock, value: unknown) => async () => { read(); return value }
  const stops = [
    observe(queryKeys.space('w'), async () => { reads.space(); return { projects: spaceProjects() } }),
    observe(queryKeys.projectBoard('p1'), answer(reads.board, { ok: true })),
    observe(queryKeys.projectLabels('p1'), answer(reads.labels, [])),
    observe(queryKeys.projectMembers('p1'), answer(reads.members, [])),
    observe(queryKeys.projectViews('p1'), answer(reads.views, [])),
  ]
  return { client, reads, stop: () => stops.forEach((stop) => stop()) }
}

describe('a Project whose feed ended with "not found"', () => {
  it('is read again through the Space first, and not at all when the Space no longer lists it', async () => {
    let listed = [{ id: 'p1' }]
    const { client, reads, stop } = setup(() => listed)
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.projectViews('p1'))).toBeDefined())
    listed = []
    await settleProjectStop(client, 'p1', 404)
    expect(reads.space).toHaveBeenCalledTimes(2)
    // None of the Project's reads was made again: no 404, no console error.
    expect(reads.board).toHaveBeenCalledTimes(1)
    expect(reads.labels).toHaveBeenCalledTimes(1)
    expect(reads.members).toHaveBeenCalledTimes(1)
    expect(reads.views).toHaveBeenCalledTimes(1)
    // What it held is marked old, for the day it is restored.
    expect(client.getQueryState(queryKeys.projectBoard('p1'))?.isInvalidated).toBe(true)
    stop()
  })

  it('is read again once, after the Space, when the Space still lists it', async () => {
    const { client, reads, stop } = setup(() => [{ id: 'p1' }])
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.projectViews('p1'))).toBeDefined())
    await settleProjectStop(client, 'p1', 404)
    expect(reads.space).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(reads.board).toHaveBeenCalledTimes(2))
    expect(reads.labels).toHaveBeenCalledTimes(2)
    stop()
  })

  it('cancels a read that is in flight and keeps what the screen held', async () => {
    let finish: (value: unknown) => void = () => undefined
    let calls = 0
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    client.setQueryData(queryKeys.projectBoard('p1'), { held: true })
    const observer = new QueryObserver(client, {
      queryKey: queryKeys.projectBoard('p1'),
      staleTime: 0,
      queryFn: () => { calls += 1; return new Promise((resolve) => { finish = resolve }) },
    })
    const stop = observer.subscribe(() => undefined)
    await vi.waitFor(() => expect(calls).toBe(1))
    const space = new QueryObserver(client, { queryKey: queryKeys.space('w'), queryFn: async () => ({ projects: [] }) })
    const stopSpace = space.subscribe(() => undefined)
    await settleProjectStop(client, 'p1', 404)
    finish({ late: true })
    expect(client.getQueryData(queryKeys.projectBoard('p1'))).toEqual({ held: true })
    expect(calls).toBe(1)
    stop()
    stopSpace()
  })

  it('reads the Project as before when the person lost access (403) instead of it being gone', async () => {
    const { client, reads, stop } = setup(() => [])
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.projectViews('p1'))).toBeDefined())
    await settleProjectStop(client, 'p1', 403)
    await vi.waitFor(() => expect(reads.board).toHaveBeenCalledTimes(2))
    stop()
  })
})
