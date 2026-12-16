import { describe, expect, it, vi } from 'vitest'
import { checkOfflineWebSocket, jsdomWebSocket, takeRealRequests } from './noNetwork'

// The guard that keeps a unit test off the network: it is itself tested, so it cannot stop working without a test saying so.
describe('the unit tests\' network guard', () => {
  it('refuses a real fetch as a network failure, and records the URL and the caller', async () => {
    await expect(fetch('/v1/me')).rejects.toThrow('A unit test made a real network request: GET /v1/me')
    const [seen] = takeRealRequests()
    expect(seen).toContain('GET /v1/me')
    expect(seen).toContain('noNetwork.test')
  })

  it('refuses a real XMLHttpRequest too', () => {
    const request = new XMLHttpRequest()
    request.open('GET', 'http://localhost:3000/v1/server-info')
    expect(() => request.send()).toThrow('real network request')
    expect(takeRealRequests()).toHaveLength(1)
  })

  it('leaves a test that replaces fetch itself alone', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () => new Response('ok')) as typeof fetch
    expect(await (await fetch('/anything')).text()).toBe('ok')
    globalThis.fetch = original
    expect(takeRealRequests()).toHaveLength(0)
  })

  // jsdom's own WebSocket opens its connection through jsdom's resource loader (undici), which Node 22 rejects ("invalid onError
  // method", an unhandled error attributed to the file running) and Node 24 lets through. A test that undoes its stubs must not
  // bring that socket back: the live socket of a screen under test (the Doc's, the Project's) is the offline one.
  it('keeps the offline WebSocket when a test undoes its stubbed globals', () => {
    vi.stubGlobal('navigator', { ...navigator })
    vi.unstubAllGlobals()
    const socket = new WebSocket('ws://localhost:3000/v1/ws/docs/p1')
    expect(socket.readyState, 'never connects').toBe(WebSocket.CLOSED)
    expect(window.WebSocket).toBe(WebSocket)
  })

  it('records a test that brought jsdom\'s real WebSocket back, and puts the offline one in again; a fake of its own is its business', () => {
    const offline = globalThis.WebSocket
    class FakeSocket {}
    Object.defineProperty(globalThis, 'WebSocket', { value: FakeSocket, configurable: true, writable: true })
    checkOfflineWebSocket()
    expect(globalThis.WebSocket, 'a test\'s own fake stays').toBe(FakeSocket)
    expect(takeRealRequests()).toHaveLength(0)
    Object.defineProperty(globalThis, 'WebSocket', { value: jsdomWebSocket, configurable: true, writable: true })
    checkOfflineWebSocket()
    expect(globalThis.WebSocket).toBe(offline)
    const [seen] = takeRealRequests()
    expect(seen).toContain('WebSocket')
  })
})
