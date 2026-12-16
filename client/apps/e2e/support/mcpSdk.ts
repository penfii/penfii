import { Client, StreamableHTTPClientTransport, UnauthorizedError, auth, type OAuthClientProvider } from '@modelcontextprotocol/client'
import type { Browser } from '@playwright/test'
import { approveConsent } from './mcpGrant'

// A standard MCP client (the official TypeScript SDK) against the disposable stack: it finds the authorization server from the
// gateway's own answers (protected-resource metadata, authorization-server metadata), registers itself, makes the PKCE request,
// sends the person to the consent page (driven in a browser here) and exchanges the code, then connects. Nothing about the
// gateway is assumed beyond its address, so a protocol or contract gap shows as an SDK error.

export function gatewayUrl(): URL {
  const base = process.env.E2E_BASE_URL
  if (!base) throw new Error('E2E_BASE_URL is required')
  return new URL('/mcp', base)
}

/** In-memory OAuth client state for one registered client; it records what the SDK did so a spec can assert on it. */
export class SdkOAuth implements OAuthClientProvider {
  readonly redirect: string
  info: { client_id: string } | undefined
  stored: { access_token: string; refresh_token?: string; token_type: string; expires_in?: number; scope?: string } | undefined
  authorizationUrl: URL | undefined
  registrations = 0
  verifier = ''

  constructor(private readonly name: string, private readonly scope: string) {
    this.redirect = `${new URL(gatewayUrl()).origin}/e2e-mcp-callback`
  }

  get redirectUrl() { return this.redirect }
  get clientMetadata() {
    return { client_name: this.name, redirect_uris: [this.redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: this.scope }
  }
  clientInformation() { return this.info as never }
  saveClientInformation(info: never) { this.registrations += 1; this.info = info }
  tokens() { return this.stored as never }
  saveTokens(tokens: never) { this.stored = tokens }
  redirectToAuthorization(url: URL) { this.authorizationUrl = url }
  saveCodeVerifier(value: string) { this.verifier = value }
  codeVerifier() { return this.verifier }
}

export type SdkConnection = { client: Client; transport: StreamableHTTPClientTransport }

/** The protocol era a connection asks for: the SDK's default `initialize` handshake, or the stateless revision pinned. */
export type Era = 'legacy' | 'auto' | { pin: string }

function open(provider: SdkOAuth, era: Era): SdkConnection {
  return { client: new Client({ name: 'e2e-sdk-client', version: '1.0.0' }, { versionNegotiation: { mode: era } }), transport: new StreamableHTTPClientTransport(gatewayUrl(), { authProvider: provider }) }
}

/**
 * Asks for `scopes` at once, as a client that knows what it needs does (the authorization request carries them), instead of
 * starting with what the gateway's 401 offers and stepping up. The consent page shows what was asked and nothing else.
 */
export async function connectWithScopes(browser: Browser, email: string, provider: SdkOAuth, scopes: readonly string[], era: Era = 'auto'): Promise<SdkConnection> {
  const outcome = await auth(provider, { serverUrl: gatewayUrl(), scope: scopes.join(' ') })
  if (outcome !== 'REDIRECT') throw new Error(`expected an authorization request, got ${String(outcome)}`)
  const back = await approveConsent(browser, email, provider.authorizationUrl!.href, provider.redirect, scopes)
  if (!back.searchParams.get('code')) throw new Error(`the authorization was refused: ${back.searchParams.get('error') ?? 'no code'}`)
  if (back.searchParams.get('state') !== provider.authorizationUrl!.searchParams.get('state')) throw new Error('the authorization answer carries another state')
  const connection = open(provider, era)
  await connection.transport.finishAuth(back.searchParams)
  const ready = open(provider, era)
  await ready.client.connect(ready.transport)
  return ready
}

/** Connects; when the gateway answers 401 the SDK discovers, registers and builds the authorization request, which `consent` approves. */
export async function connectWithConsent(browser: Browser, email: string, provider: SdkOAuth, scopes: readonly string[], era: Era = 'legacy'): Promise<SdkConnection> {
  let connection = open(provider, era)
  try {
    await connection.client.connect(connection.transport)
    return connection
  } catch (caught) {
    if (!(caught instanceof UnauthorizedError)) throw caught
  }
  if (!provider.authorizationUrl) throw new Error('the SDK asked for authorization but built no authorization request')
  const back = await approveConsent(browser, email, provider.authorizationUrl.href, provider.redirect, scopes)
  if (!back.searchParams.get('code')) throw new Error(`the authorization was refused: ${back.searchParams.get('error') ?? 'no code'}`)
  // The SDK checks `iss` (RFC 9207) but not `state`: that is the client's own check.
  if (back.searchParams.get('state') !== provider.authorizationUrl.searchParams.get('state')) throw new Error('the authorization answer carries another state')
  await connection.transport.finishAuth(back.searchParams)
  connection = open(provider, era)
  await connection.client.connect(connection.transport)
  return connection
}

/** One raw `tools/call` of the stateless revision (headers mirrored from the body), to see the HTTP answer an SDK hides behind its errors. */
export async function rawToolCall(token: string | null, name: string, args: Record<string, unknown>): Promise<Response> {
  return fetch(gatewayUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'e2e-raw', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } },
    }),
  })
}

/** An OAuth endpoint call as a public client (form body); the answer's tokens are never put into a message. */
export async function oauthForm(path: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(new URL(path, gatewayUrl()), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} }
}

/** The status of a `tools/list` with a bearer token (or none), and the challenge it carries. */
export async function listStatus(token: string | null): Promise<{ status: number; challenge: string | null }> {
  const response = await fetch(gatewayUrl(), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  await response.text()
  return { status: response.status, challenge: response.headers.get('www-authenticate') }
}
