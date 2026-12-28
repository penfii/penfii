import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { ApiError } from '@penfii/api-client'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUserSocket } from './useUserSocket'

class FakeSocket {
  static last: FakeSocket | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.last = this
  }
  close() {}
  say(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}
vi.mock('../../api', () => ({ api: new Proxy({}, { get: () => vi.fn().mockResolvedValue({ accessVersion: 'v1' }) }) }))

function Probe() {
  useUserSocket()
  return null
}

beforeEach(() => {
  FakeSocket.last = null
  vi.stubGlobal('WebSocket', FakeSocket)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const down = new ApiError(503, 'db_unavailable', 'database unavailable')
const signs: Array<[string, (socket: FakeSocket) => void]> = [
  ['a heartbeat of the socket that stayed up', (socket) => socket.say({ v: 1, type: 'user.heartbeat', accessVersion: 'v1' })],
  ['the socket ready', (socket) => socket.say({ v: 1, type: 'user.ready', accessVersion: 'v1' })],
  ['the browser online again', () => window.dispatchEvent(new Event('online'))],
]

describe('a read that failed while the server was unavailable (UI-1 O-9)', () => {
  it.each(signs)('is asked again on %s, once, and no other failure is', async (_name, sign) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>)
    await waitFor(() => expect(FakeSocket.last).not.toBeNull())
    const inbox = vi.fn().mockRejectedValueOnce(down).mockResolvedValue(['row'])
    const refused = vi.fn().mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    const stops = [['inbox-list'], ['refused-list']].map((queryKey, index) =>
      new QueryObserver(client, { queryKey, queryFn: index === 0 ? inbox : refused }).subscribe(() => undefined))
    await waitFor(() => expect([client.getQueryState(['inbox-list'])?.status, client.getQueryState(['refused-list'])?.status]).toEqual(['error', 'error']))

    // A heartbeat without a version: the database did not answer the server either.
    FakeSocket.last!.say({ v: 1, type: 'user.heartbeat' })
    expect(inbox.mock.calls.length).toBe(1)
    sign(FakeSocket.last!)
    await waitFor(() => expect(client.getQueryData(['inbox-list'])).toEqual(['row']))
    expect([inbox.mock.calls.length, refused.mock.calls.length]).toEqual([2, 1])
    for (const stop of stops) stop()
  })
})
