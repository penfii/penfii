import { afterEach, describe, expect, it, vi } from 'vitest'
import { settledOrAfter } from './accessCatchUp'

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
