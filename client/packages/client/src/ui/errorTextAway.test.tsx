import { beforeEach, describe, expect, it } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { loadCatalog } from '../i18n/catalog'
import { errorText } from './errorText'

// UI-3 O-4: while the server is away a person reads that, never "HTTP 502"; a coded answer keeps its own words.
const AWAY = 'The server is not answering. Try again in a moment'

// The setup clears the chosen language after every case.
beforeEach(async () => {
  localStorage.setItem('penfii.locale', 'en-US')
  await loadCatalog('en-US')
})

describe('errorText while the server is away', () => {
  it.each([
    ['a 502 from a proxy', new ApiError(502, 'error', 'HTTP 502'), AWAY],
    ['a 503', new ApiError(503, 'error', 'HTTP 503'), AWAY],
    ['a 504', new ApiError(504, 'error', 'HTTP 504'), AWAY],
    ['a 500 without a code', new ApiError(500, 'error', 'HTTP 500'), AWAY],
    ['a gateway’s own sentence without a code', new ApiError(502, 'error', 'upstream connect error'), AWAY],
    ['a coded 503 without a sentence', new ApiError(503, 'maintenance', 'HTTP 503'), AWAY],
    ['no answer at all', new TypeError('Failed to fetch'), AWAY],
    ['the database away', new ApiError(503, 'db_unavailable', 'db'), 'database'],
    ['a coded 500, whose sentence is the server\'s own', new ApiError(500, 'internal', 'internal error'), 'fallback'],
    ['a refusal with its sentence', new ApiError(403, 'forbidden', 'Not yours'), 'Not yours'],
    ['a status without a sentence below 500', new ApiError(413, 'error', 'HTTP 413'), 'fallback'],
    ['anything else', new Error('boom'), 'fallback'],
  ])('%s', (_name, error, said) => {
    expect(errorText(error, 'fallback', 'database')).toBe(said)
  })
})

// The server words its refusals in English only: a Korean reader first reads what failed, in Korean.
describe('the reason the server gives, in Korean', () => {
  it('stands behind the sentence of the screen', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    await loadCatalog('ko-KR')
    expect(errorText(new ApiError(403, 'forbidden', 'Not yours, not $& either'), '저장하지 못했습니다.')).toBe('저장하지 못했습니다. (서버가 알린 이유: Not yours, not $& either)')
    expect(errorText(new ApiError(500, 'internal', 'internal error'), '저장하지 못했습니다.')).toBe('저장하지 못했습니다.')
  })
})
