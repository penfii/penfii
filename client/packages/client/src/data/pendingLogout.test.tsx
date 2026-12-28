import { LOGOUT_WAIT_MS } from '@penfii/api-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { finishPendingLogout, pendingLogout } from './pendingLogout'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('finishing a sign-out against a server that answers nothing (PFI-254)', () => {
  it('gives up on the sign-out and then on the look at `me`, and stays signed out', async () => {
    const asked: string[] = []
    // A request that only its own abort ends.
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      asked.push(`${init.method} ${url.slice(url.indexOf('/v1'))}`)
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
    }))
    localStorage.setItem('penfii.pendingLogout', JSON.stringify({ sessionId: '00000000-0000-4000-8000-000000000001', restorePushFor: null }))
    vi.useFakeTimers()
    let done: boolean | undefined
    void finishPendingLogout().then((result) => { done = result })
    await vi.advanceTimersByTimeAsync(2 * LOGOUT_WAIT_MS)
    expect(asked).toEqual(['POST /v1/session/logout', 'GET /v1/me'])
    expect(done).toBe(false)
    expect(pendingLogout()).toBe(true)
  })
})
