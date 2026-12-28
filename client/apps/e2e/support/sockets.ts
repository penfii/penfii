import type { BrowserContext, Page, WebSocketRoute } from '@playwright/test'
import { expect } from './test'

/** What the three browsers say about a socket that was taken away or refused. */
export const CUT_SOCKET = /WebSocket|CLOSE_NORMAL|establish a connection to the server at ws:/

/** What a test reads of a frame it holds. */
export type Frame = { type?: string; messageId?: string; messageVersion?: number; ticketId?: string; ticketRevisionNo?: number }

/**
 * The live sockets of a page or a context that match `address`, under the test's hand: they can be cut and refused, what
 * the server says can be held and replayed, and they can stop delivering without being closed. Call before the page
 * that opens them is loaded.
 *
 * A socket the route has seen is not yet one the server tells of changes. Before a change that the page has to hear of
 * through its socket, wait for `subscribed()`.
 */
export async function heldSockets(target: Page | BrowserContext, address: RegExp = /\/v1\/ws/) {
  const open = new Set<WebSocketRoute>()
  const deaf = new Set<WebSocketRoute>()
  let newest: WebSocketRoute | null = null
  let held: { socket: WebSocketRoute; message: string | Buffer }[] = []
  let refusing = false
  let holding = false
  let ready = 0
  let connections = 0

  await target.routeWebSocket(address, (socket) => {
    if (refusing) return void socket.close()
    newest = socket
    connections += 1
    open.add(socket)
    const server = socket.connectToServer()
    server.onMessage((message) => {
      if (/"type":"[a-z]+\.ready"/.test(String(message))) ready += 1
      if (deaf.has(socket)) return
      if (holding) held.push({ socket, message })
      else socket.send(message)
    })
    server.onClose((code, reason) => {
      if (!deaf.has(socket)) void socket.close({ code, reason })
    })
  })

  const deliver = (messages: typeof held) => {
    holding = false
    held = []
    for (const { socket, message } of messages) socket.send(message)
  }

  return {
    /**
     * Waits until the server has said `…ready` `times` times on these sockets: it has subscribed them to what changes,
     * and only what changes from then on is told to them. (A conversation's socket says nothing of the kind.)
     */
    subscribed: (times = 1, timeout?: number) => expect.poll(() => ready, { message: 'the server has subscribed the socket', timeout }).toBeGreaterThanOrEqual(times),
    /** How many connections have been let through so far. */
    connections: () => connections,
    /** How often the server has said `…ready` so far, for `subscribed` to count on from. */
    readied: () => ready,
    /** Closes the newest connection as the server would with this code. */
    close: async (code: number, reason: string) => newest?.close({ code, reason }),
    /** Closes what is open and every new connection, until `restore` or `allow`. */
    async cut() {
      refusing = true
      await Promise.all([...open].map((socket) => socket.close()))
      open.clear()
    },
    /** Lets them connect again, and tells the page it is online so that it tries now rather than at the end of its pause. */
    async restore(page: Page) {
      refusing = false
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
    },
    /** Lets them connect again, when the page next tries of its own. */
    allow() {
      refusing = false
    },
    /** From here on what the server says is kept back, until `release` or `replay`. */
    hold() {
      holding = true
    },
    /** What is held, read as the frames they are. */
    heldFrames: () => held.map(({ message }) => JSON.parse(String(message)) as Frame),
    /** Delivers what was held, once and in order, as if it had only been slow. */
    release: () => deliver(held),
    /** Delivers what was held, newest first and each twice. */
    replay: () => deliver([...held].reverse().flatMap((message) => [message, message])),
    /** The sockets open now deliver nothing from here on, not even their close: the connection is dead and does not say so. */
    deafen() {
      for (const socket of open) deaf.add(socket)
    },
    /** A frame as if the server had sent it, on the newest of these sockets whose path is `pathname`. */
    send(pathname: string, frame: unknown) {
      const socket = [...open].reverse().find((each) => new URL(each.url()).pathname === pathname)
      if (!socket) throw new Error(`the page has no socket at ${pathname}`)
      socket.send(JSON.stringify(frame))
    },
  }
}

/** The live sockets of a context, which a test takes away and gives back: while cut, every new one is closed at once. */
export async function cuttableSockets(context: BrowserContext, sockets: RegExp = /\/v1\/ws\//) {
  const held = await heldSockets(context, sockets)
  return {
    cut: held.cut,
    /**
     * Gives the sockets back and waits until `page` is connected. The page is told it is online, which makes it try at
     * once: left alone, its next try comes after a random wait of up to 30 seconds.
     */
    async restore(page: Page) {
      await expect(async () => {
        await held.restore(page)
        await expect(page.locator('.connection-pill.is-reconnecting')).toHaveCount(0, { timeout: 1_000 })
      }).toPass()
    },
  }
}

/**
 * Makes a change of access reach this page the way one made by `admin-cli` does: with no notice, only through the version
 * in a heartbeat. The runner cannot run `admin-cli` against its stack, so the change is made in the app and its notices are
 * withheld from the browser: from `withhold()` on, the sockets open then deliver nothing and are not closed. `beat()` then
 * sends the user socket the heartbeat the server would have sent on a socket it had not closed, with the version the
 * server answers this person now. Call before the page is opened.
 */
export async function withheldNotices(page: Page): Promise<{ withhold: () => void; beat: () => Promise<void> }> {
  const held = await heldSockets(page, /\/v1\/ws\//)
  return {
    withhold: held.deafen,
    beat: async () => {
      const me = (await (await page.request.get('/v1/me')).json()) as { accessVersion: string }
      held.send('/v1/ws/user', { v: 1, type: 'user.heartbeat', accessVersion: me.accessVersion, heartbeatSec: 15 })
    },
  }
}
