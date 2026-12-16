import { createHash, randomBytes } from 'node:crypto'
import type { Browser } from '@playwright/test'
import { accountA, accountB, passwordFor } from './accounts'

// An MCP access token of a test account, made the way a real client makes it: dynamic client registration, the
// authorization request, the consent page (driven in a browser: the scopes are ticked and Allow is pressed) and the PKCE
// token exchange. For the specs that talk to the MCP gateway (`mcp-web`, `pfi-r3-docs`).
//
// It only runs against the disposable stack that `run.sh` starts (loopback origin, `E2E_MCP_OAUTH=1`, MCP and registration
// switched on there) and only for the two seeded owner accounts. A hand-made token in `E2E_MCP_TOKEN` is used as it is (and revoked afterwards only when the spec asks for it).
// Every failed or throttled answer (401, 429) stops at once: a retry can extend a lock.

/** The scopes the MCP specs need: nothing that is `*:manage` or `*:delete`, so the consent asks for no recent sign-in. */
export const MCP_SPEC_SCOPES = [
  'workspace:read', 'member:read', 'member:write', 'search:read',
  'ticket:read', 'ticket:write', 'project:read', 'project:write',
  'doc:read', 'doc:write', 'conversation:read', 'conversation:write',
  'file:read', 'file:write', 'team:write', 'admin:read',
] as const

export type McpGrant = { token: string; revoke: () => Promise<void> }

/** The token for `email`, or `null` when this run has no way to get one (the specs then skip). */
export async function acquireMcpGrant(browser: Browser, email: string, options: { revokeGiven?: boolean } = {}): Promise<McpGrant | null> {
  const given = process.env.E2E_MCP_TOKEN
  if (given) return { token: given, revoke: options.revokeGiven ? () => revokeToken(given) : async () => {} }
  if (process.env.E2E_MCP_OAUTH !== '1') return null
  const token = await authorize(browser, email)
  return { token, revoke: () => revokeToken(token) }
}

function origin(): string {
  const base = process.env.E2E_BASE_URL
  if (!base) throw new Error('E2E_BASE_URL is required')
  const url = new URL(base)
  // Never a shared deployment: this signs in and grants access. Two stacks are disposable by construction: one on a loopback
  // origin, and the `tls` stack that run.sh makes behind a certificate of its own test CA (E2E_STACK_PROFILE=tls, which names
  // itself in E2E_STACK_TLS and in E2E_REMOTE_ORIGIN, at the test name only that stack serves).
  const ownTlsStack = process.env.E2E_STACK_TLS === '1' && process.env.E2E_REMOTE_ORIGIN === url.origin && url.protocol === 'https:' && url.hostname === 'penfii-e2e.test'
  if (!ownTlsStack && (process.env.E2E_REMOTE_ORIGIN || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('the MCP sign-in helper runs only against a disposable stack on a loopback origin')
  }
  return url.origin
}

function stop(what: string, status: number): never {
  throw new Error(`${what} returned HTTP ${status}${status === 401 || status === 429 ? '; stop without retry' : ''}`)
}

/**
 * Signs `email` in once and presses Allow on the consent page of `authorizationUrl` with `scopes` ticked (the page of a real
 * client's authorization request); returns the redirect the page followed, which carries `code` and `state` (or `error`).
 */
export async function approveConsent(browser: Browser, email: string, authorizationUrl: string, redirect: string, scopes: readonly string[]): Promise<URL> {
  const base = origin()
  if (email !== accountA.email && email !== accountB.email) throw new Error(`${email} is not one of the seeded owner accounts`)
  if (!passwordFor(email)) throw new Error(`the password of ${email} is not set (E2E_PASSWORD, E2E_PASSWORD_A or E2E_PASSWORD_B)`)
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block', baseURL: base })
  try {
    // One sign-in, through the API so that its status is seen; the page then carries the session cookie.
    const login = await context.request.post('/v1/session/login', { headers: { 'x-penfii-client': '1' }, data: { email, password: passwordFor(email) } })
    if (!login.ok()) stop(`sign-in of ${email}`, login.status())
    const page = await context.newPage()
    const callback = new Promise<URL>((resolve) => {
      void page.route(`${redirect}*`, async (route) => {
        resolve(new URL(route.request().url()))
        await route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' })
      })
    })
    await page.goto(authorizationUrl)
    await page.waitForURL(/\/consent\?request=/)
    // The page loads the request and the session before it shows the permissions.
    await page.locator('.consent-actions button.btn-primary').waitFor()
    // The groups are folded; their rows are in the page, so open them and tick what is asked.
    const details = page.locator('button.consent-details')
    for (let index = 0; index < await details.count(); index += 1) {
      if (await details.nth(index).getAttribute('aria-expanded') === 'false') await details.nth(index).click()
    }
    for (const scope of scopes) {
      const box = page.locator('li.consent-row', { has: page.locator('code', { hasText: new RegExp(`^${scope}$`) }) }).getByRole('checkbox')
      if (await box.count() !== 1) throw new Error(`the consent page does not offer ${scope}; it offers: ${(await page.locator('code').allTextContents()).join(', ')}`)
      await box.check()
    }
    await page.locator('.consent-actions button.btn-primary').click()
    const back = await callback
    await context.request.post('/v1/session/logout', { headers: { 'x-penfii-client': '1' } })
    return back
  } finally {
    await context.close()
  }
}

async function authorize(browser: Browser, email: string): Promise<string> {
  const base = origin()
  if (email !== accountA.email && email !== accountB.email) throw new Error(`${email} is not one of the seeded owner accounts`)
  // The seed set this password before the stack came up; an empty one would fail the first login and start a lock.
  if (!passwordFor(email)) throw new Error(`the password of ${email} is not set (E2E_PASSWORD, E2E_PASSWORD_A or E2E_PASSWORD_B)`)

  // A loopback address of the stack itself: the page never reaches the server for it (the route below answers), and no engine
  // refuses it as a blocked port.
  const redirect = `${base}/e2e-mcp-callback`
  const registered = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'e2e-mcp', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  })
  if (registered.status !== 201) stop('client registration', registered.status)
  const clientId = ((await registered.json()) as { client_id: string }).client_id

  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(8).toString('hex')
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect, scope: MCP_SPEC_SCOPES.join(' '), state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: `${base}/mcp`,
  })

  const back = await approveConsent(browser, email, `${base}/oauth/authorize?${query}`, redirect, MCP_SPEC_SCOPES)
  if (back.searchParams.get('state') !== state) throw new Error('the authorization answer carries another state')
  const code = back.searchParams.get('code')
  if (!code) throw new Error(`the authorization was refused: ${back.searchParams.get('error') ?? 'no code'}`)

  const exchanged = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource: `${base}/mcp` }),
  })
  if (!exchanged.ok) stop('token exchange', exchanged.status)
  return ((await exchanged.json()) as { access_token: string }).access_token
}

async function revokeToken(token: string): Promise<void> {
  const response = await fetch(`${process.env.E2E_BASE_URL}/oauth/revoke`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }),
  })
  if (!response.ok) throw new Error(`OAuth token revocation returned HTTP ${response.status}`)
}
