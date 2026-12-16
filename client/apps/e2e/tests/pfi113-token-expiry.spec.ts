import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { SdkOAuth, connectWithScopes, listStatus } from '../support/mcpSdk'

// PFI-113: an access token that has expired is challenged with 401 invalid_token (a new sign-in or a refresh is how the client
// goes on), and the official SDK client goes on by itself with its refresh token. Needs a stack made with a short lifetime:
// `E2E_MCP_ACCESS_TTL_SECONDS=<n> apps/e2e/run.sh pfi113-token-expiry.spec.ts` (test stack only; the default is one hour).

const ttl = Number(process.env.E2E_MCP_ACCESS_TTL_SECONDS || 0)
test.skip(process.env.E2E_MCP_OAUTH !== '1', 'needs the disposable stack of run.sh (E2E_MCP_OAUTH=1)')
test.skip(!ttl, 'set E2E_MCP_ACCESS_TTL_SECONDS (a stack of run.sh made with a short access-token lifetime)')

test('an expired access token is refused with invalid_token, and the SDK client refreshes and goes on', async ({ browser }) => {
  test.setTimeout((ttl + 90) * 1000)
  const provider = new SdkOAuth('e2e-sdk-expiry', 'workspace:read ticket:read')
  const { client } = await connectWithScopes(browser, accountA.email, provider, ['workspace:read', 'ticket:read'])
  try {
    expect(provider.stored!.expires_in).toBe(ttl)
    const first = provider.stored!.access_token
    expect((await listStatus(first)).status, 'a fresh token works').toBe(200)
    expect((await client.callTool({ name: 'workspace_list', arguments: {} })).isError ?? false).toBe(false)

    // The token expires on its own: no revocation, no refresh. The raw request is challenged the way the gateway challenges
    // a missing token, with the reason in `error`.
    await expect.poll(async () => (await listStatus(first)).status, { message: 'the access token expires', timeout: (ttl + 30) * 1000, intervals: [1000] }).toBe(401)
    const challenge = (await listStatus(first)).challenge ?? ''
    expect(challenge).toMatch(/^Bearer /)
    expect(challenge).toContain('invalid_token')
    expect(challenge).toContain('resource_metadata=')

    // The client has a refresh token: its next call succeeds with a new access token, and the old one stays refused.
    const result = await client.callTool({ name: 'workspace_list', arguments: {} })
    expect(result.isError ?? false).toBe(false)
    expect(provider.stored!.access_token, 'the SDK refreshed').not.toBe(first)
    expect((await listStatus(provider.stored!.access_token)).status).toBe(200)
    expect((await listStatus(first)).status).toBe(401)
  } finally {
    await client.close()
  }
})
