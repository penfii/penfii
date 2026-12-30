import { renderHook } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { describe, expect, it } from 'vitest'
import { noAnswer, useRetryKey } from './lostAnswer'

describe('whether the server said what became of a write', () => {
  it.each<[string, unknown, boolean]>([
    ['no answer at all', new TypeError('Failed to fetch'), true],
    ['a gateway that answers for the server', new ApiError(502, 'error', 'HTTP 502'), true],
    ['a failure of the server on the way', new ApiError(500, 'internal', 'x'), true],
    ['a request given up on, which may still be carried out', new ApiError(408, 'error', 'x'), true],
    ['an answer for another session', new ApiError(0, 'session_changed', 'x'), true],
    ['a write that never left, offline', new ApiError(0, 'offline', 'x'), false],
    ['a refusal', new ApiError(403, 'forbidden', 'x'), false],
    ['a conflict', new ApiError(409, 'version_conflict', 'x'), false],
  ])('%s', (_name, cause, unknown) => {
    expect(noAnswer(cause)).toBe(unknown)
  })
})

describe('the keys of a form', () => {
  it('are the same for the same content, also after something else was sent, and new once forgotten', () => {
    const { result, rerender } = renderHook(() => useRetryKey())
    const first = result.current.keyFor({ name: 'a' })
    const other = result.current.keyFor({ name: 'b' })
    rerender()
    expect(other).not.toBe(first)
    expect(result.current.keyFor({ name: 'a' })).toBe(first)
    result.current.forget()
    expect(result.current.keyFor({ name: 'a' })).not.toBe(first)
  })
})
