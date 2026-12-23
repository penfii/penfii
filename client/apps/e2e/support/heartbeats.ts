import type { BrowserContext, Page } from '@playwright/test'

// A live socket that says it sends heartbeats is taken as dead after about 35 s of silence, counted on the page's clock. A
// spec that moves that clock passes time in which the server, on its own clock, sends nothing: the client would rightly
// drop every socket, connect again and read what it may have missed, which is not what such a spec counts. The clock belongs
// to the browser context: moving it in one tab moves it in every tab of the context.

/** The longest step between two heartbeats, in page time. */
const STEP_MS = 15_000

type Tracked = { socket: WebSocket; heartbeatSec?: number; accessVersion?: unknown }
type Tracking = Window & { liveSocketsForHeartbeats?: Tracked[] }

/**
 * Call before the pages are opened, with the context when more than one of its tabs holds a socket: their sockets are
 * remembered, with what their frames said about heartbeats.
 */
export async function trackLiveSockets(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    const tracked: Tracked[] = []
    ;(window as Tracking).liveSocketsForHeartbeats = tracked
    window.WebSocket = class extends window.WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        const entry: Tracked = { socket: this }
        tracked.push(entry)
        this.addEventListener('message', (event: MessageEvent) => {
          try {
            const frame = JSON.parse(String(event.data)) as { heartbeatSec?: number; accessVersion?: unknown }
            if (frame.heartbeatSec) entry.heartbeatSec = frame.heartbeatSec
            if (frame.accessVersion !== undefined) entry.accessVersion = frame.accessVersion
          } catch {
            // Not a frame that says anything about heartbeats.
          }
        })
      }
    }
  })
}

/** What the server would have sent by now: a heartbeat on every open socket that has said it sends them. */
async function beat(context: BrowserContext): Promise<void> {
  await Promise.all(context.pages().map((page) => page.evaluate(() => {
    for (const { socket, heartbeatSec, accessVersion } of (window as Tracking).liveSocketsForHeartbeats ?? []) {
      if (socket.readyState !== WebSocket.OPEN || !heartbeatSec) continue
      const user = new URL(socket.url).pathname === '/v1/ws/user'
      const frame = user ? { v: 1, type: 'user.heartbeat', heartbeatSec, accessVersion } : { v: 1, type: 'heartbeat', heartbeatSec }
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }))
    }
  })))
}

/**
 * Moves the installed clock of a page's context on, with the heartbeats of the sockets of its tracked tabs. `fastForward` fires each due timer once per
 * step, `runFor` as often as it is due.
 */
export async function passTime(page: Page, ms: number, move: 'fastForward' | 'runFor' = 'fastForward'): Promise<void> {
  for (let left = ms; left > 0; left -= STEP_MS) {
    await page.clock[move](Math.min(left, STEP_MS))
    await beat(page.context())
  }
}
