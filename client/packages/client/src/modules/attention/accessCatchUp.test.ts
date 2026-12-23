import { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '../../queryKeys'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settledOrAfter, ofLostProject, ofOneProject } from './accessCatchUp'

describe('settledOrAfter', () => {
  afterEach(() => vi.useRealTimers())

  it('lets what waits for a read that never settles go on after the time given', async () => {
    vi.useFakeTimers()
    const done = vi.fn()
    void settledOrAfter(new Promise(() => undefined), 5000).then(done)
    await vi.advanceTimersByTimeAsync(4999)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('goes on at once when the read settles, answered or failed', async () => {
    vi.useFakeTimers()
    const done = vi.fn()
    void settledOrAfter(Promise.reject(new Error('offline')), 5000).then(done)
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toHaveBeenCalledTimes(1)
  })
})

describe('the queries of one Project', () => {
  const space = (participating: boolean | null) => ({ projects: participating === null ? [] : [{ id: 'p', participating }] })
  const spaceOf = (participating: boolean | null, at = 10) => {
    const client = new QueryClient()
    client.setQueryData(queryKeys.space('w'), space(participating), { updatedAt: at })
    return client
  }
  const KEYS = [queryKeys.projectBoard('p'), queryKeys.projectViews('p'), queryKeys.docTree('w', 'p'), queryKeys.docHome('w', 'p'), queryKeys.docRecent('w', 'p'), queryKeys.docActivity('w', 'p')]

  it('are those whose key names one Project, and no list of the whole Workspace', () => {
    for (const queryKey of KEYS) expect(ofOneProject({ queryKey }), JSON.stringify(queryKey)).toBe(true)
    for (const queryKey of [queryKeys.docTree('w'), queryKeys.docHome('w'), queryKeys.space('w'), queryKeys.wideViews('TEAM', 't'), queryKeys.favorites('w')]) {
      expect(ofOneProject({ queryKey }), JSON.stringify(queryKey)).toBe(false)
    }
  })

  it.each(KEYS)('%j is of a lost Project only by a fresh Space that leaves it out or lists it without the person', (...queryKey) => {
    expect(ofLostProject(spaceOf(null), { queryKey }, 5)).toBe(true)
    expect(ofLostProject(spaceOf(false), { queryKey }, 5)).toBe(true)
    // Another role in the same Project: still taken part in, so it is read.
    expect(ofLostProject(spaceOf(true), { queryKey }, 5)).toBe(false)
    // An answer from before the catch-up proves nothing.
    expect(ofLostProject(spaceOf(null), { queryKey }, 20)).toBe(false)
    expect(ofLostProject(new QueryClient(), { queryKey }, 5)).toBe(false)
  })

  it('looks for a Board’s Project in every Space held', () => {
    const client = spaceOf(true)
    client.setQueryData(queryKeys.space('other'), { projects: [] }, { updatedAt: 10 })
    expect(ofLostProject(client, { queryKey: queryKeys.projectBoard('p') }, 5)).toBe(false)
  })
})
