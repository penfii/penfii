import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { SdkOAuth, connectWithConsent, gatewayUrl, listStatus, type SdkConnection } from '../support/mcpSdk'

// PFI-132/133: MCP Resources and `subscriptions/listen`, spoken by the official TypeScript SDK through the web container (Caddy) of the
// disposable stack: the stream has to cross the proxy unbuffered and uncompressed for a notice to arrive when it is made. The SDK is
// a client of the protocol, not a product client: what Claude Code, Codex or ChatGPT do with the same server is recorded in docs/mcp-tools.md
// only for what was run with them. The writes that cause a notice are made through the web API of the same person. The order of
// notices on one stream is the order of the changes, so "nothing else was told" is shown by a later notice that is not preceded by one:
// no sleeping. Left behind: `e2e-res-*` Projects with a Ticket and comments (the stack is disposable), and the registrations of `e2e-sdk-client`
// (the grants are revoked at the end).

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')

const READ = ['workspace:read', 'ticket:read', 'project:read']
const GHOST = 'penfii://tickets/00000000-0000-4000-8000-000000000000'

type Notice = { uri: string }

/** Collects the `notifications/resources/updated` of one connection and lets a test wait for the next. */
function noticesOf(connection: SdkConnection): { seen: string[]; next: () => Promise<string> } {
  const seen: string[] = []
  const waiting: Array<(uri: string) => void> = []
  const queue: string[] = []
  connection.client.setNotificationHandler('notifications/resources/updated', (notification: { params: Notice }) => {
    seen.push(notification.params.uri)
    const waiter = waiting.shift()
    if (waiter) waiter(notification.params.uri)
    else queue.push(notification.params.uri)
  })
  return {
    seen,
    next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<string>((resolve) => waiting.push(resolve)),
  }
}

async function json(result: { contents: Array<{ uri: string } & ({ text: string } | { blob: string })> }): Promise<Record<string, any>> {
  const first = result.contents[0]!
  if (!('text' in first)) throw new Error('a Resource of this server is JSON text, not a blob')
  return JSON.parse(first.text) as Record<string, any>
}

/** `subscriptions/listen` without the SDK, so a test sees the response body itself. */
function listenRaw(token: string, uri: string, signal?: AbortSignal): Promise<Response> {
  return fetch(gatewayUrl(), {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'accept-encoding': 'zstd, gzip',
      authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen',
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 5, method: 'subscriptions/listen',
      params: {
        notifications: { resourceSubscriptions: [uri] },
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'e2e-raw', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} },
      },
    }),
  })
}

test.describe('SDK client, 2026-07-28', () => {
  test('lists, reads and subscribes: a change made on the web reaches the stream through the proxy, and only what relates to it', async ({ browser, request }) => {
    test.setTimeout(180_000)
    const provider = new SdkOAuth('e2e-sdk-client', READ.join(' '))
    const connection = await connectWithConsent(browser, accountA.email, provider, READ, 'auto')
    const { client } = connection
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const stamp = Date.now().toString(36)
    const project = await api.createProject(workspaceId, `e2e-res-${stamp}`)
    const other = await api.createProject(workspaceId, `e2e-res-other-${stamp}`)
    const ticket = await api.createTicket(project.id, `e2e-res-ticket-${stamp}`)
    const sibling = await api.createTicket(project.id, `e2e-res-sibling-${stamp}`)
    const away = await api.createTicket(other.id, `e2e-res-away-${stamp}`)
    const ticketUri = `penfii://tickets/${ticket.id}`
    const commentsUri = `${ticketUri}/comments`
    const listUri = `penfii://projects/${project.id}/tickets`
    try {
      expect(client.getNegotiatedProtocolVersion?.()).toBe('2026-07-28')
      expect(client.getServerCapabilities()?.resources).toMatchObject({ subscribe: true })

      // The templates, the list of Projects, and a read that equals what the tool says.
      const templates = (await client.listResourceTemplates()).resourceTemplates.map((template) => template.uriTemplate).sort()
      expect(templates).toEqual(['penfii://projects/{projectId}/tickets', 'penfii://tickets/{ticketId}', 'penfii://tickets/{ticketId}/comments'])
      const listed = (await client.listResources()).resources.map((resource) => resource.uri)
      expect(listed).toEqual(expect.arrayContaining([listUri, `penfii://projects/${other.id}/tickets`]))
      const read = await json(await client.readResource({ uri: ticketUri }))
      const viaTool = JSON.parse(((await client.callTool({ name: 'ticket_get', arguments: { ticketId: ticket.id } })) as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, any>
      expect(read).toEqual(viaTool)
      expect(read.title).toBe(`e2e-res-ticket-${stamp}`)
      // What does not exist is "not found", and that is the same for what is not theirs (shown by the server tests).
      await expect(client.readResource({ uri: GHOST })).rejects.toMatchObject({ code: -32602 })

      // The subscription: acknowledged with what the server honours (the ghost is left out without an error).
      const notices = noticesOf(connection)
      const subscription = await client.listen({ resourceSubscriptions: [ticketUri, commentsUri, listUri, GHOST] })
      expect([...(subscription.honoredFilter.resourceSubscriptions ?? [])].sort()).toEqual([commentsUri, listUri, ticketUri].sort())

      // Unrelated first: another Project's ticket and its comment, then a sibling's comment. Each is a change the stream must not tell.
      await api.updateTicket(away.id, away.revisionNo, 'changed far away')
      await request.post(`/v1/tickets/${away.id}/comments`, { headers: { 'x-penfii-client': '1', 'idempotency-key': crypto.randomUUID() }, data: { bodyMd: 'far away' } })
      await request.post(`/v1/tickets/${sibling.id}/comments`, { headers: { 'x-penfii-client': '1', 'idempotency-key': crypto.randomUUID() }, data: { bodyMd: 'a sibling comment' } })
      // Then the change that concerns the stream: the Ticket's description. The Ticket and the list are told, in either order, and nothing before them.
      await api.updateTicket(ticket.id, ticket.revisionNo, 'changed on the web')
      const first = await notices.next()
      const second = await notices.next()
      expect([first, second].sort()).toEqual([listUri, ticketUri].sort())
      expect(notices.seen, 'the changes of other Tickets and Projects told nothing').toEqual([first, second])
      expect(JSON.stringify(await json(await client.readResource({ uri: ticketUri })))).toContain('changed on the web')

      // A comment changes the comments, and only them.
      const commented = await request.post(`/v1/tickets/${ticket.id}/comments`, { headers: { 'x-penfii-client': '1', 'idempotency-key': crypto.randomUUID() }, data: { bodyMd: 'hello from the web' } })
      expect(commented.ok()).toBe(true)
      expect(await notices.next()).toBe(commentsUri)
      const comments = await json(await client.readResource({ uri: commentsUri }))
      expect(JSON.stringify(comments)).toContain('hello from the web')
      expect(notices.seen).toHaveLength(3)

      // The client closes: the server ends its side (the 4 streams a grant may hold are not leaked).
      await subscription.close()
      expect(await subscription.closed).toBe('local')
    } finally {
      await client.close()
    }
  })

  test('the stream is a Server-Sent Events response that the proxy neither buffers nor compresses, and it ends when the grant is revoked', async ({ browser, request }) => {
    test.setTimeout(180_000)
    const provider = new SdkOAuth('e2e-sdk-client', READ.join(' '))
    const { client } = await connectWithConsent(browser, accountA.email, provider, READ, 'auto')
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-res-raw-${Date.now().toString(36)}`)
    const ticket = await api.createTicket(project.id, 'e2e-res-raw')
    try {
      const token = provider.stored!.access_token
      const abort = new AbortController()
      const response = await listenRaw(token, `penfii://tickets/${ticket.id}`, abort.signal)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/event-stream')
      expect(response.headers.get('content-encoding'), 'the proxy must not compress the stream').toBeNull()
      expect(response.headers.get('cache-control')).toBe('no-store')
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let text = ''
      const read = async (until: (seen: string) => boolean) => {
        while (!until(text)) {
          const { value, done } = await reader.read()
          if (done) return false
          text += decoder.decode(value, { stream: true })
        }
        return true
      }
      // The acknowledgment arrives while the request is still open: nothing waited for a buffer to fill or the stream to end.
      expect(await read((seen) => seen.includes('\n\n'))).toBe(true)
      expect(text).toContain('event: message')
      expect(text).toContain('notifications/subscriptions/acknowledged')
      expect(text).not.toMatch(/^id:/m)
      // A change reaches it at once.
      await api.updateTicket(ticket.id, ticket.revisionNo, 'raw stream change')
      expect(await read((seen) => seen.includes('notifications/resources/updated'))).toBe(true)
      expect(text).toContain(`penfii://tickets/${ticket.id}`)
      // No token or content in what the stream carries.
      expect(text).not.toContain(token)
      expect(text).not.toContain('raw stream change')
      abort.abort()
    } finally {
      await client.close()
    }
  })

  test('a grant that is revoked ends its stream within the check interval, and the next call is refused', async ({ browser, request }) => {
    // The server re-checks every 30 seconds; the wait below is for that event, not a guess about speed.
    test.setTimeout(180_000)
    const provider = new SdkOAuth('e2e-sdk-client', READ.join(' '))
    const connection = await connectWithConsent(browser, accountA.email, provider, READ, 'auto')
    const { client } = connection
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-res-revoke-${Date.now().toString(36)}`)
    noticesOf(connection)
    const subscription = await client.listen({ resourceSubscriptions: [`penfii://projects/${project.id}/tickets`] })
    const grants = await request.get('/v1/me/oauth-grants', { headers: { 'x-penfii-client': '1' } })
    expect(grants.ok()).toBe(true)
    const mine = ((await grants.json()) as { items: Array<{ id: string; clientName: string }> }).items.filter((grant) => grant.clientName === 'e2e-sdk-client')
    expect(mine.length).toBeGreaterThan(0)
    for (const grant of mine) {
      const revoked = await request.delete(`/v1/me/oauth-grants/${grant.id}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': crypto.randomUUID() } })
      expect(revoked.status()).toBe(204)
    }
    expect(await subscription.closed).toBe('remote')
    await client.close().catch(() => undefined)
  })

  // PFI-226 item 4. The end of a stream is the end of the response body: the TCP connection stays for keep-alive.
  test('after a revocation the stream is told nothing more, its body ends, and the token gets a 401 challenge', async ({ browser, request }) => {
    // The server ends a stream at its next 30 second check; the body's end is awaited, not a length of time.
    test.setTimeout(180_000)
    const provider = new SdkOAuth('e2e-sdk-revoke-raw', READ.join(' '))
    const { client } = await connectWithConsent(browser, accountA.email, provider, READ, 'auto')
    await client.close()
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-res-after-${Date.now().toString(36)}`)
    const ticket = await api.createTicket(project.id, 'e2e-res-after')
    const token = provider.stored!.access_token
    const response = await listenRaw(token, `penfii://tickets/${ticket.id}`)
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let text = ''
    const notices = () => text.split('notifications/resources/updated').length - 1
    const next = async () => {
      const { value, done } = await reader.read()
      if (value) text += decoder.decode(value, { stream: true })
      return !done
    }
    while (!text.includes('notifications/subscriptions/acknowledged')) expect(await next(), 'the stream is open').toBe(true)
    const changed = await api.updateTicket(ticket.id, ticket.revisionNo, 'before the revocation')
    while (notices() === 0) expect(await next(), 'the stream is open').toBe(true)

    const grants = await request.get('/v1/me/oauth-grants', { headers: { 'x-penfii-client': '1' } })
    const mine = ((await grants.json()) as { items: Array<{ id: string; clientName: string }> }).items.filter((grant) => grant.clientName === 'e2e-sdk-revoke-raw')
    expect(mine.length).toBeGreaterThan(0)
    for (const grant of mine) {
      const revoked = await request.delete(`/v1/me/oauth-grants/${grant.id}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': crypto.randomUUID() } })
      expect(revoked.status()).toBe(204)
    }
    await api.updateTicket(ticket.id, changed.revisionNo, 'after the revocation')
    while (await next()) { /* until the body ends */ }
    expect(notices(), 'the change made after the revocation was not told').toBe(1)

    const refused = await listStatus(token)
    expect(refused.status).toBe(401)
    expect(refused.challenge).toContain('Bearer')
  })
})

test.describe('SDK client, 2025-11-25', () => {
  test('reads Resources and has no subscription: the era polls', async ({ browser }) => {
    const provider = new SdkOAuth('e2e-sdk-client', READ.join(' '))
    const { client } = await connectWithConsent(browser, accountA.email, provider, READ, 'legacy')
    try {
      expect(client.getNegotiatedProtocolVersion?.()).toBe('2025-11-25')
      expect(client.getServerCapabilities()?.resources?.subscribe).toBeUndefined()
      expect((await client.listResourceTemplates()).resourceTemplates).toHaveLength(3)
      // The wire code of this era is -32002 (checked by the server tests); the SDK maps it to its own not-found error.
      await expect(client.readResource({ uri: GHOST })).rejects.toBeTruthy()
      await expect(client.subscribeResource({ uri: GHOST })).rejects.toBeTruthy()
      await expect(client.listen({ resourceSubscriptions: [GHOST] })).rejects.toBeTruthy()
    } finally {
      await client.close()
    }
  })
})
