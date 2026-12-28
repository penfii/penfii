// @vitest-environment jsdom
import { ApiError } from '@penfii/api-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadCatalog } from '../i18n/catalog'
import { saveLocale } from '../i18n/locale'
import { errorText } from '../ui/errorText'
import { createQueryClient } from '../data/queryClient'

const tooMany = () => new ApiError(429, 'rate_limited', 'too many attempts, try again later', { retryAfterSeconds: 7 })

describe('a read refused as too many', () => {
  afterEach(() => { vi.useRealTimers() })

  it('is sent again once, after the seconds the server asked for', async () => {
    vi.useFakeTimers()
    const client = createQueryClient()
    const read = vi.fn(() => Promise.reject(tooMany()))
    const done = client.fetchQuery({ queryKey: ['limited'], queryFn: read }).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(6_999)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(await done).toBeInstanceOf(ApiError)
  })

  it('is worded in the person\'s language', async () => {
    saveLocale('ko-KR')
    await loadCatalog('ko-KR')
    expect(errorText(tooMany(), 'fallback')).toBe('요청이 많아 잠시 후 다시 시도해야 합니다.')
    expect(errorText(new ApiError(429, 'rate_limited', 'locked', { retryAfterSeconds: 841 }), 'fallback')).toBe('요청이 많아 15분 뒤에 다시 시도해야 합니다.')
  })
})
