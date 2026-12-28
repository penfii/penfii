import { describe, expect, it } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { lostRead } from './QueryError'

// UI-3 L-1: a later failure keeps what was read; only a refusal (or nothing ever read) leaves nothing to show.
describe('lostRead', () => {
  const failed = (error: unknown, data: unknown) => lostRead({ isError: true, error, data })

  it('keeps what was read through a server or network failure', () => {
    expect(failed(new ApiError(502, 'error', 'HTTP 502'), [])).toBe(false)
    expect(failed(new TypeError('Failed to fetch'), {})).toBe(false)
    expect(failed(new ApiError(429, 'rate_limited', 'x'), {})).toBe(false)
  })

  it('has nothing to show after a refusal, or when nothing was read', () => {
    expect(failed(new ApiError(403, 'forbidden', 'x'), {})).toBe(true)
    expect(failed(new ApiError(404, 'not_found', 'x'), {})).toBe(true)
    expect(failed(new ApiError(502, 'error', 'HTTP 502'), undefined)).toBe(true)
    expect(lostRead({ isError: false, error: null, data: undefined })).toBe(false)
  })
})
