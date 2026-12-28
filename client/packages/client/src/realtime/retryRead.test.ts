// @vitest-environment jsdom
import { ApiError } from '@penfii/api-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readUntilAnswered, wakeReads } from './retryRead'

describe('a followed read refused as too many', () => {
  afterEach(() => { vi.useRealTimers() })

  it('waits at least as long as the server asked, whatever wakes the others', async () => {
    vi.useFakeTimers()
    const read = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ApiError(429, 'rate_limited', 'too many', { retryAfterSeconds: 45 }))
      .mockResolvedValue('read')
    const done = readUntilAnswered(read, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(0)
    wakeReads()
    await vi.advanceTimersByTimeAsync(44_999)
    wakeReads()
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(done).resolves.toBe('read')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('is given up when nobody wants the answer any more', async () => {
    vi.useFakeTimers()
    const stop = new AbortController()
    const read = vi.fn(() => Promise.reject(new ApiError(429, 'rate_limited', 'too many', { retryAfterSeconds: 45 })))
    const done = readUntilAnswered(read, stop.signal).catch((error: unknown) => (error as Error).name)
    await vi.advanceTimersByTimeAsync(0)
    stop.abort()
    await expect(done).resolves.toBe('AbortError')
    expect(read).toHaveBeenCalledTimes(1)
  })
})
