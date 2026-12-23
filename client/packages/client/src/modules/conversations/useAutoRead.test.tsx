import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReadRequest, ReadResult } from '@penfii/contracts'
import { ApiError } from '@penfii/api-client'
import { useAutoRead } from './useAutoRead'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})
beforeEach(() => vi.useFakeTimers())

describe('an automatic read that another tab has overtaken (PFI-236)', () => {
  it('is not sent again with the new generation, and a later one is still only automatic', async () => {
    // This tab still holds generation 1; in another tab the person has marked "unread" since (generation 2).
    const post = vi.fn<(body: ReadRequest, key: string) => Promise<ReadResult>>()
      .mockRejectedValue(new ApiError(409, 'stale_read', 'stale read'))
    const first = [1, 2]
    const own: number[] = []
    const view = renderHook(({ generation, seqs }) => useAutoRead({
      active: true,
      generation,
      readThroughSeq: 0,
      visibleSeqs: seqs,
      ownSeqs: own,
      loadedSeqs: seqs,
      hasOlder: false,
      manualUnread: false,
      post,
      refreshGeneration: () => Promise.resolve(2),
      onSuccess: () => undefined,
      onStale: (next) => view.rerender({ generation: next, seqs }),
    }), { initialProps: { generation: 1, seqs: first } })

    await act(() => vi.runAllTimersAsync())
    expect(post.mock.calls.map(([body]) => [body.generation, body.readThroughSeq, body.scope])).toEqual([[1, 2, 'auto']])

    // A message arrives. "Read through 3" goes as an automatic read too, which the server refuses at or past the mark.
    view.rerender({ generation: 2, seqs: [1, 2, 3] })
    await act(() => vi.runAllTimersAsync())
    expect(post.mock.calls.map(([body]) => [body.generation, body.readThroughSeq, body.scope])).toEqual([[1, 2, 'auto'], [2, 3, 'auto']])
  })
})
