/**
 * A unit test never makes a real network request. A screen under test that asks the server something its test did not mock
 * (the session, the server's limits, a list) used to reach the runtime's fetch, which under jsdom rejects inside undici
 * ("invalid onError method") and surfaced as an unhandled error attributed to whatever file was running, with every test
 * green. Now the request is refused as a network failure would be, and the test that made it fails, naming the URL and the
 * code that asked. A test that wants a fetch replaces it itself (`vi.stubGlobal('fetch', ...)`).
 */
const realRequests: string[] = []

function where(): string {
  return (new Error().stack ?? '').split('\n').slice(3).map((line) => line.trim()).filter((line) => !/node_modules|test\/noNetwork\.ts:/.test(line)).slice(0, 4).join('\n      ')
}

function refuseFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url?: string } | null)?.url ?? String(input)
  const method = init?.method ?? (input as { method?: string } | null)?.method ?? 'GET'
  realRequests.push(`${method} ${url}\n      ${where()}`)
  return Promise.reject(new TypeError(`A unit test made a real network request: ${method} ${url}`))
}

export function installNoNetwork(): void {
  globalThis.fetch = refuseFetch as typeof fetch
  // jsdom's XMLHttpRequest reaches the network the same way.
  if (typeof XMLHttpRequest !== 'undefined') {
    XMLHttpRequest.prototype.send = function refuseSend(this: XMLHttpRequest) {
      realRequests.push(`XMLHttpRequest ${this.responseURL || '(a request)'}\n      ${where()}`)
      throw new DOMException('A unit test made a real network request', 'NetworkError')
    }
  }
}

/** What was refused since the last call; the test that made it fails (setup.ts), a test of the guard takes it itself. */
export function takeRealRequests(): string[] {
  return realRequests.splice(0)
}

export function failOnRealRequests(): void {
  checkOfflineWebSocket()
  const found = takeRealRequests()
  if (found.length > 0) {
    throw new Error(`A unit test made a real network request. Mock the api (or the module that asks) for it:\n  ${found.join('\n  ')}`)
  }
}

/**
 * Tests never open a real socket. jsdom's WebSocket opens its connection through jsdom's own resource loader (undici), and
 * Node 22's bundled undici rejects that ("invalid onError method"): an unhandled error attributed to whichever file was running
 * with every test green (CI runs Node 22; Node 24 lets it through). A socket that never connects is what a screen without a
 * server looks like.
 */
class OfflineWebSocket extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = OfflineWebSocket.CLOSED
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  constructor(readonly url: string) {
    super()
  }
  send() {}
  close() {}
}

/** The WebSocket jsdom provides (what the offline one replaces); set when the offline one is first installed. */
export let jsdomWebSocket: typeof WebSocket | undefined

/**
 * Installed by plain assignment, not `vi.stubGlobal`: a test that calls `vi.unstubAllGlobals()` (to undo its own stubs) undoes
 * every stub, this one too, and the real socket came back for the rest of the file.
 */
export function installOfflineWebSocket(): void {
  jsdomWebSocket ??= globalThis.WebSocket
  for (const target of [globalThis, typeof window === 'undefined' ? undefined : window]) {
    if (target) Object.defineProperty(target, 'WebSocket', { value: OfflineWebSocket, configurable: true, writable: true })
  }
}

/** After a test: the socket must still be the offline one. If a test put another back, that is said (and undone) here. */
export function checkOfflineWebSocket(): void {
  if (jsdomWebSocket !== undefined && globalThis.WebSocket === jsdomWebSocket) {
    realRequests.push(`WebSocket: a test brought jsdom's real WebSocket back (it reaches the network through jsdom's loader, which Node 22 rejects)\n      ${where()}`)
    installOfflineWebSocket()
  }
}

