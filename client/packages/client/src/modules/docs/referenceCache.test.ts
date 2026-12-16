import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReferenceResolver } from './referenceCache'

const id = '33333333-3333-4333-8333-333333333333'
afterEach(() => vi.useRealTimers())

describe('ReferenceResolver', () => {
  it('asks a failed batch again, and a refresh asks for what is on screen again', async () => {
    vi.useFakeTimers()
    const fetchAll = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([{ kind: 'DOC', id, available: true, title: 'Plan' }])
    const resolver = new ReferenceResolver(fetchAll, 5, 100)
    resolver.want('DOC', id)
    await vi.advanceTimersByTimeAsync(10)
    expect(resolver.peek('DOC', id)).toMatchObject({ available: false })
    await vi.advanceTimersByTimeAsync(200)
    expect(fetchAll).toHaveBeenCalledTimes(2)
    expect(resolver.peek('DOC', id)).toMatchObject({ available: true, title: 'Plan' })
    fetchAll.mockResolvedValue([{ kind: 'DOC', id, available: false }])
    resolver.refresh()
    await vi.advanceTimersByTimeAsync(10)
    expect(resolver.peek('DOC', id)).toMatchObject({ available: false })
  })
})
