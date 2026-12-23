import { describe, expect, it } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { isAccessRefusal } from './accessRefusal'

describe('isAccessRefusal', () => {
  it.each([
    [404, 'not_found', true],
    [403, 'forbidden', true],
    [403, 'not_a_member', true],
    [403, 'reauth_required', false],
    [403, 'error', false],
    [404, 'error', false],
    [401, 'unauthorized', false],
    [409, 'version_conflict', false],
    [429, 'rate_limited', false],
    [500, 'internal', false],
    [503, 'db_unavailable', false],
  ])('%i %s: %s', (status, code, refused) => {
    expect(isAccessRefusal(new ApiError(status, code, 'x'))).toBe(refused)
  })

  it('is not one without an answer from the server', () => {
    expect(isAccessRefusal(new TypeError('Failed to fetch'))).toBe(false)
    expect(isAccessRefusal(undefined)).toBe(false)
  })
})
