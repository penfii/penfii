import type { Page, WebSocketRoute } from '@playwright/test'

/**
 * Makes a change of access reach this page the way one made by `admin-cli` does: with no notice, only through the version
 * in a heartbeat. The runner cannot run `admin-cli` against its stack, so the change is made in the app and its notices are
 * withheld from the browser: from `withhold()` on, the sockets open then deliver nothing and are not closed. `beat()` then
 * sends the user socket the heartbeat the server would have sent on a socket it had not closed, with the version the
 * server answers this person now. Call before the page is opened.
 */
export async function withheldNotices(page: Page): Promise<{ withhold: () => void; beat: () => Promise<void> }> {
  const withheld = new Set<WebSocketRoute>()
  const open = new Set<WebSocketRoute>()
  let user: WebSocketRoute | null = null
  await page.routeWebSocket(/\/v1\/ws\//, (socket) => {
    const server = socket.connectToServer()
    open.add(socket)
    if (new URL(socket.url()).pathname === '/v1/ws/user') user = socket
    server.onMessage((message) => {
      if (!withheld.has(socket)) socket.send(message)
    })
    server.onClose((code, reason) => {
      if (!withheld.has(socket)) void socket.close({ code, reason })
    })
  })
  return {
    withhold: () => open.forEach((socket) => withheld.add(socket)),
    beat: async () => {
      const me = (await (await page.request.get('/v1/me')).json()) as { accessVersion: string }
      if (!user) throw new Error('the page has no user socket')
      user.send(JSON.stringify({ v: 1, type: 'user.heartbeat', accessVersion: me.accessVersion, heartbeatSec: 15 }))
    },
  }
}
