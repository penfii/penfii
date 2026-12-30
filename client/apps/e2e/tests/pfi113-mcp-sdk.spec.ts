import { OAuthError, UnauthorizedError } from '@modelcontextprotocol/client'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs } from '../support/api'
import { SdkOAuth, connectWithConsent, gatewayUrl, listStatus, oauthForm, rawToolCall, type Era } from '../support/mcpSdk'

// PFI-113: a standard MCP client (the official TypeScript SDK) against the gateway of the disposable stack, through the lifecycle a
// real client goes through: discovery, registration, PKCE authorization with consent, connect, tools/list, tool calls, refusal for a
// missing scope, refresh with rotation, revocation. Both protocol eras of the gateway are used (the SDK's default `initialize`
// handshake, and the stateless revision 2026-07-28 it finds by `server/discover`). The consent page is driven in a browser;
// everything else is what the SDK sends. Tokens are never printed. Left behind: `e2e-sdk-client` registrations and their grants
// (revoked at the end of each test).

test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')

const ERAS: Array<{ name: string; era: Era; version: string }> = [
  { name: 'initialize handshake', era: 'legacy', version: '2025-11-25' },
  { name: 'server/discover', era: 'auto', version: '2026-07-28' },
  { name: 'pinned 2026-07-28', era: { pin: '2026-07-28' }, version: '2026-07-28' },
]

const READ = ['workspace:read', 'ticket:read']

async function text(result: unknown): Promise<Record<string, any>> {
  const content = (result as { content: Array<{ text: string }> }).content
  return JSON.parse(content[0]!.text) as Record<string, any>
}

for (const { name, era, version } of ERAS) {
  test.describe(`SDK client, ${name}`, () => {
    test('discovers, registers, authorizes with PKCE and consent, connects, lists tools and calls them', async ({ browser }) => {
      const provider = new SdkOAuth('e2e-sdk-client', READ.join(' '))
      const { client } = await connectWithConsent(browser, accountA.email, provider, READ, era)
      try {
        // What the SDK built from the gateway's own metadata.
        const url = provider.authorizationUrl!
        expect(url.origin + url.pathname).toBe(new URL('/oauth/authorize', gatewayUrl()).href)
        expect(url.searchParams.get('response_type')).toBe('code')
        expect(url.searchParams.get('code_challenge_method')).toBe('S256')
        expect(url.searchParams.get('resource')).toBe(gatewayUrl().href)
        expect(url.searchParams.get('client_id')).toBe(provider.info!.client_id)
        expect(url.searchParams.get('redirect_uri')).toBe(provider.redirect)
        expect(provider.registrations, 'registered once').toBe(1)
        expect(provider.stored!.token_type).toBe('Bearer')
        expect(provider.stored!.expires_in).toBe(Number(process.env.E2E_MCP_ACCESS_TTL_SECONDS || 3600))
        expect(provider.stored!.refresh_token, 'a refresh token is issued').toBeTruthy()
        expect(provider.stored!.scope).toContain('ticket:read')
        expect(provider.stored!.scope, 'a default consent grants no write').not.toMatch(/:write|:manage|:delete/)

        expect(client.getServerVersion()?.name).toBe('penfii')
        expect(client.getNegotiatedProtocolVersion?.()).toBe(version)
        const tools = (await client.listTools()).tools
        const names = tools.map((tool) => tool.name)
        expect(names).toEqual(expect.arrayContaining(['workspace_list', 'ticket_get', 'ticket_create', 'doc_text_edit']))
        expect(new Set(names).size, 'no tool listed twice').toBe(names.length)
        for (const tool of tools) expect(tool.inputSchema.type, tool.name).toBe('object')

        const workspaces = (await text(await client.callTool({ name: 'workspace_list', arguments: {} }))).workspaces as Array<{ id: string }>
        expect(workspaces.length).toBeGreaterThan(0)
        // A tool refusal is a result with `isError`, not an HTTP error: a Ticket nobody has is not_found.
        const missing = await client.callTool({ name: 'ticket_get', arguments: { ticketId: '00000000-0000-4000-8000-000000000000' } })
        expect((missing as { isError?: boolean }).isError).toBe(true)
        expect(JSON.stringify(missing)).toContain('not_found')
      } finally {
        await client.close()
      }
    })

    test('refuses a write the grant does not cover: 403 insufficient_scope, the SDK asks for the missing scope, nothing is written', async ({ browser, request }) => {
      const provider = new SdkOAuth('e2e-sdk-client', READ.join(' '))
      const { client } = await connectWithConsent(browser, accountA.email, provider, READ, era)
      const api = await apiAs(request, accountA.email)
      const workspaceId = await api.workspaceId()
      const channelName = `e2e-sdk-${Date.now().toString(36)}`
      try {
        // The raw answer first: HTTP 403, the challenge names what is missing, then what the connection has; the result repeats it.
        const raw = await rawToolCall(provider.stored!.access_token, 'channel_create', { workspaceId, name: channelName })
        expect(raw.status).toBe(403)
        const challenge = raw.headers.get('www-authenticate') ?? ''
        expect(challenge).toContain('error="insufficient_scope"')
        expect(challenge).toMatch(/scope="[^"]*conversation:write[^"]*"/)
        const body = await raw.json() as { result?: { isError?: boolean; _meta?: Record<string, string[]> } }
        expect(body.result?.isError).toBe(true)
        expect((body.result?._meta?.['mcp/www_authenticate'] ?? []).join(' ')).toContain('insufficient_scope')

        // The SDK treats it as the step-up of the authorization framework: a new authorization request for the union of the scopes.
        provider.authorizationUrl = undefined
        const refused = await client.callTool({ name: 'channel_create', arguments: { workspaceId, name: channelName } }).then(() => null, (caught: unknown) => caught)
        expect(refused).toBeInstanceOf(UnauthorizedError)
        const asked = (provider.authorizationUrl as URL | undefined)?.searchParams.get('scope') ?? ''
        expect(asked.split(' ')).toEqual(expect.arrayContaining([...READ, 'conversation:write']))

        // No side effect: no such channel exists.
        const channels = await api.request.get(`/v1/workspaces/${workspaceId}/channels`, { headers: { 'x-penfii-client': '1' } })
        expect(await channels.text()).not.toContain(channelName)
        // The grant itself is unchanged and still reads.
        expect((await text(await client.callTool({ name: 'workspace_list', arguments: {} }))).workspaces.length).toBeGreaterThan(0)
      } finally {
        await client.close()
      }
    })
  })
}

test.describe('tokens', () => {
  test('a refresh rotates both tokens; sent twice it gets the same answer; replaying an older refresh token ends the whole grant', async ({ browser }) => {
    const provider = new SdkOAuth('e2e-sdk-client', 'workspace:read')
    const { client } = await connectWithConsent(browser, accountA.email, provider, ['workspace:read'], 'auto')
    try {
      const first = provider.stored!
      const clientId = provider.info!.client_id
      const refreshed = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token!, client_id: clientId, resource: gatewayUrl().href })
      expect(refreshed.status).toBe(200)
      expect(refreshed.body.refresh_token).not.toBe(first.refresh_token)
      expect(refreshed.body.access_token).not.toBe(first.access_token)
      expect((await listStatus(refreshed.body.access_token)).status, 'the new access token works').toBe(200)
      const old = await listStatus(first.access_token)
      expect(old.status, 'the previous access token ended with the refresh').toBe(401)
      expect(old.challenge).toContain('invalid_token')

      // The same request again, as after a lost answer (PFI-365): the same tokens, and nothing ends.
      const again = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token!, client_id: clientId })
      expect(again.status).toBe(200)
      expect(again.body.access_token).toBe(refreshed.body.access_token)
      expect(again.body.refresh_token).toBe(refreshed.body.refresh_token)
      const second = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token, client_id: clientId })
      expect(second.status).toBe(200)

      const replay = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token!, client_id: clientId })
      expect(replay.status).toBe(400)
      expect(replay.body.error).toBe('invalid_grant')
      // An older refresh token being presented is a stolen one as far as the server can tell: the family ends.
      expect((await listStatus(second.body.access_token)).status).toBe(401)
      const latest = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: second.body.refresh_token, client_id: clientId })
      expect(latest.status).toBe(400)
      expect(latest.body.error).toBe('invalid_grant')
    } finally {
      await client.close()
    }
  })

  test('revoking the access token ends it and the SDK refreshes on its own; revoking the refresh token ends the connection', async ({ browser }) => {
    const provider = new SdkOAuth('e2e-sdk-client', 'workspace:read')
    const { client } = await connectWithConsent(browser, accountA.email, provider, ['workspace:read'], 'auto')
    try {
      const first = provider.stored!
      expect((await oauthForm('/oauth/revoke', { token: first.access_token, client_id: provider.info!.client_id })).status).toBe(200)
      const ended = await listStatus(first.access_token)
      expect(ended.status).toBe(401)
      expect(ended.challenge).toMatch(/resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/)
      // The SDK meets the 401, refreshes with its refresh token and repeats the call.
      expect((await text(await client.callTool({ name: 'workspace_list', arguments: {} }))).workspaces.length).toBeGreaterThan(0)
      expect(provider.stored!.access_token).not.toBe(first.access_token)

      // Revoking the refresh token takes the grant with it.
      const second = provider.stored!
      expect((await oauthForm('/oauth/revoke', { token: second.refresh_token!, client_id: provider.info!.client_id })).status).toBe(200)
      expect((await listStatus(second.access_token)).status, 'the access token of that grant ended with it').toBe(401)
      const gone = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: second.refresh_token!, client_id: provider.info!.client_id })
      expect(gone.status).toBe(400)
      const refused = await client.callTool({ name: 'workspace_list', arguments: {} }).then(() => null, (caught: unknown) => caught)
      // The SDK tried the refresh token, was told invalid_grant, and gives up with that error: the client has to authorize again.
      expect(refused instanceof OAuthError || refused instanceof UnauthorizedError, `got ${String(refused)}`).toBe(true)
    } finally {
      await client.close()
    }
  })

  test('a person ending the connection in the web app ends the tokens at once', async ({ browser, request }) => {
    const provider = new SdkOAuth('e2e-sdk-client', 'workspace:read')
    const { client } = await connectWithConsent(browser, accountA.email, provider, ['workspace:read'], 'auto')
    try {
      const api = await apiAs(request, accountA.email)
      const listed = await api.request.get('/v1/me/oauth-grants', { headers: { 'x-penfii-client': '1' } })
      expect(listed.status()).toBe(200)
      const grants = await listed.json() as { items?: Array<{ id: string; clientName?: string; client?: { name?: string } }> } | Array<{ id: string; clientName?: string }>
      const rows = Array.isArray(grants) ? grants : grants.items ?? []
      const mine = rows.filter((row) => JSON.stringify(row).includes('e2e-sdk-client'))
      expect(mine.length, 'the connected app is listed with the name it registered').toBeGreaterThan(0)
      const first = provider.stored!
      for (const row of mine) {
        const removed = await api.request.delete(`/v1/me/oauth-grants/${row.id}`, { headers: { 'x-penfii-client': '1' } })
        expect(removed.status()).toBeLessThan(300)
      }
      expect((await listStatus(first.access_token)).status).toBe(401)
      const refresh = await oauthForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: first.refresh_token!, client_id: provider.info!.client_id })
      expect(refresh.status).toBe(400)
    } finally {
      await client.close()
    }
  })

  test('the gateway answers a call without a token with a challenge that points at its metadata, and has no stream', async () => {
    const none = await listStatus(null)
    expect(none.status).toBe(401)
    expect(none.challenge).toMatch(/^Bearer /)
    expect(none.challenge).toContain('resource_metadata=')
    expect((await fetch(gatewayUrl())).status, 'GET has no stream').toBe(405)
    const query = await fetch(`${gatewayUrl().href}?access_token=pfa_nothing`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(query.status, 'a token in the query string is never looked at').toBe(401)
  })
})
