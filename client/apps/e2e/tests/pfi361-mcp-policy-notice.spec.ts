import type { Page, TestInfo } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-361: the consent page and "Connected apps" say where Workspace policy blocks AI apps or lets them only read. The
// policy answers are made here (the stored policy of the shared test Workspaces is not changed); 390 wide, both languages.

async function policies(page: Page, blocked: string) {
  await page.route('**/v1/workspaces/*/mcp-policy', async (route) => {
    const workspaceId = new URL(route.request().url()).pathname.split('/')[3]!
    await route.fulfill({ json: { workspaceId, mcpEnabled: workspaceId !== blocked, allowWrite: false, allowDestructive: false, allowAdministrative: false, isDefault: false, updatedAt: null, version: 1 } })
  })
}

async function check(page: Page, testInfo: TestInfo, name: string, lines: RegExp[]) {
  for (const line of lines) await expect(page.getByText(line).first()).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  await page.screenshot({ path: testInfo.outputPath(`${name}.png`), fullPage: true })
}

test.use({ viewport: { width: 390, height: 844 } })

test('Connected apps and the consent page name the Workspaces that block AI apps or keep them to reading', async ({ page, request }, testInfo) => {
  const api = await apiAs(request, accountA.email)
  const blocked = await api.workspaceId()
  await logIn(page, accountA.email)
  await policies(page, blocked)
  const redirect = new URL('/e2e-mcp-callback', testInfo.project.use.baseURL).href
  const registered = await request.post('/oauth/register', { data: { client_name: 'e2e-pfi361', redirect_uris: [redirect], token_endpoint_auth_method: 'none' } })
  expect(registered.status()).toBe(201)
  const query = new URLSearchParams({
    response_type: 'code', client_id: ((await registered.json()) as { client_id: string }).client_id, redirect_uri: redirect, scope: 'workspace:read', state: 's',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', resource: new URL('/mcp', redirect).href,
  })

  for (const [locale, words] of [['en-US', [/: AI app \(MCP\) access is blocked by workspace policy\./]], ['ko-KR', [/: 작업공간 정책으로 AI 앱\(MCP\) 접근이 막혀 있습니다\./]]] as const) {
    await page.goto(`/w/${blocked}/settings/apps`)
    await page.evaluate((value) => localStorage.setItem('penfii.locale', value), locale)
    await page.reload()
    await check(page, testInfo, `apps-${locale}`, [...words])
    await page.goto(`/oauth/authorize?${query}`)
    await page.waitForURL(/\/consent\?request=/)
    await check(page, testInfo, `consent-${locale}`, [...words])
    // It is advice: the request can still be allowed.
    await expect(page.locator('.consent-actions button.btn-primary')).toBeEnabled()
  }
})
