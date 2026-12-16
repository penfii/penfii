import { randomUUID } from 'node:crypto'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

test('plain and Markdown webhook links render and open the address exactly as posted', async ({ page, request, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const channel = await api.createChannel(workspace, `e2e-webhook-${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?settings=1`)
  const settings = page.getByRole('dialog', { name: 'Channel settings' })
  await settings.getByRole('button', { name: 'Webhooks' }).click()
  const hooks = page.getByRole('dialog', { name: 'Incoming webhooks' })
  await hooks.getByLabel('Name', { exact: true }).fill('E2E webhook')
  await hooks.getByLabel('Author name', { exact: true }).fill('E2E Bot')
  allowProblem(/403 POST .*\/webhooks/)
  allowProblem(/Failed to load resource: the server responded with a status of 403/)
  await page.route(/\/v1\/channels\/[^/]+\/webhooks$/, (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'reauth_required', message: 'recent authentication is required', details: { methods: ['password'] } }) })
    : route.fallback(), { times: 1 })
  await hooks.getByRole('button', { name: 'Create webhook' }).click()
  const reauth = page.getByRole('dialog', { name: 'Confirm it is you' })
  await reauth.getByLabel('Password').fill(passwordFor(accountA.email))
  await reauth.getByRole('button', { name: 'Confirm' }).click()
  await expect(reauth).toHaveCount(0)
  // The secret view shows the whole address to post to; the secret is its last part.
  const shown = (await hooks.locator('code').first().innerText()).trim()
  expect(shown.startsWith(new URL('/v1/hooks/', page.url()).href)).toBe(true)
  const secret = shown.slice(shown.lastIndexOf('/') + 1)
  expect(secret.length).toBeGreaterThan(20)
  await hooks.getByRole('button', { name: 'I copied it, close' }).click()
  await hooks.locator('.dialog-actions').getByRole('button', { name: 'Close', exact: true }).click()
  await settings.locator('.channel-settings-head').getByRole('button', { name: 'Close' }).click()

  const address = 'https://example.test/build_job?branch=release_7&artifact=checks%26links'
  const plain = `Build URL: ${address}`
  const markdown = `## Build result\n\n**Passed** with \`3 checks\`.\n\n- Channel smoke test\n- [Open exact report](${address})`
  const post = (text: string, format?: 'markdown') => request.fetch(`/v1/hooks/${secret}`, { method: 'POST', data: { text, ...(format ? { format } : {}) } })
  expect((await post(plain)).status()).toBeLessThan(300)
  const plainMessage = page.getByRole('article').filter({ hasText: 'Build URL:' })
  const plainLink = plainMessage.getByRole('link', { name: address })
  await expect(plainLink).toHaveAttribute('href', address)
  await page.context().route(address, (route) => route.fulfill({ contentType: 'text/html', body: '<title>opened webhook address</title>' }))
  const plainOpened = page.waitForEvent('popup')
  await plainLink.click()
  const openedPlain = await plainOpened
  await expect(openedPlain).toHaveURL(address)
  await expect(openedPlain).toHaveTitle('opened webhook address')

  await page.goto(`/w/${workspace}/c/${channel.conversationId}`)
  expect((await post(markdown, 'markdown')).status()).toBeLessThan(300)
  const markdownMessage = page.getByRole('article').filter({ hasText: 'Build result' })
  await expect(markdownMessage.getByRole('heading', { name: 'Build result' })).toBeVisible()
  await expect(markdownMessage.getByText('Passed', { exact: true })).toBeVisible()
  await expect(markdownMessage.locator('code')).toHaveText('3 checks')
  const markdownLink = markdownMessage.getByRole('link', { name: 'Open exact report' })
  await expect(markdownLink).toHaveAttribute('href', address)
  const stored = await api.messages(channel.conversationId) as unknown as Array<{ bodyMd: string | null }>
  expect(stored.map((message) => message.bodyMd)).toContain(markdown)

  await page.context().unroute(address)
  await page.context().route(address, (route) => route.fulfill({ contentType: 'text/html', body: '<title>opened Markdown webhook address</title>' }))
  const markdownOpened = page.waitForEvent('popup')
  await markdownLink.click()
  const openedMarkdown = await markdownOpened
  await expect(openedMarkdown).toHaveURL(address)
  await expect(openedMarkdown).toHaveTitle('opened Markdown webhook address')
})

test('the incoming-webhook guide matches the API contract and returns to its management dialog', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspace = await api.workspaceId()
  const channel = await api.createChannel(workspace, `e2e-webhook-guide-${randomUUID().slice(0, 8)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/c/${channel.conversationId}?settings=1`)
  const settings = page.getByRole('dialog', { name: 'Channel settings' })
  await settings.getByRole('button', { name: 'Webhooks' }).click()
  const hooks = page.getByRole('dialog', { name: 'Incoming webhooks' })
  await hooks.getByRole('button', { name: 'Integration guide' }).click()

  const guide = page.getByRole('dialog', { name: 'Incoming webhook integration guide' })
  await expect(guide).toContainText('read-only')
  await expect(guide).toContainText('PENFII_MESSAGE_BODY_MAX_BYTES')
  await expect(guide).toContainText('UTF-8 bytes')
  await expect(guide).toContainText('65536')
  await expect(guide).toContainText('60 posts a minute')
  await expect(guide).toContainText('retryAfterSeconds')
  await expect(guide).toContainText('200 bytes')
  await expect(guide).toContainText('7 days')

  const errors = guide.getByRole('table')
  const errorActions = new Map([
    ['201', 'Keep the id from the response'],
    ['400', 'fix the body'],
    ['401', 'Check the setup'],
    ['409', 'use a new delivery id'],
    ['422', 'Remove the link'],
    ['429', 'Wait retryAfterSeconds'],
    ['5xx', 'Retry later with the same delivery id'],
  ])
  for (const [status, action] of errorActions) {
    const row = errors.locator('tbody tr').filter({ hasText: status })
    await expect(row).toBeVisible()
    await expect(row).toContainText(action)
  }

  const code = guide.locator('pre[aria-label="Request example"] code')
  await expect(code).toContainText('/v1/hooks/<WEBHOOK_SECRET>')
  await expect(code).toContainText('Content-Type: application/json')
  await expect(code).toContainText('<UNIQUE_DELIVERY_ID>')

  await guide.getByLabel('Authentication in the example').selectOption('SIGNATURE')
  await expect(code).toContainText('/v1/hooks/<WEBHOOK_ID>')
  await expect(code).toContainText('X-Penfii-Timestamp')
  await expect(code).toContainText('X-Penfii-Signature: v1=$SIG')
  await expect(code).toContainText('X-Penfii-Delivery')
  await expect(guide).toContainText('HMAC-SHA256')

  await guide.getByLabel('Message format in the example').selectOption('markdown')
  await expect(code).toContainText('"format":"markdown"')
  await expect(code).toContainText('https://example.com/releases/1.4')
  await expect(guide).toContainText('422')
  await expect(guide).toContainText('Nothing was stored')

  await guide.getByRole('button', { name: 'Back to webhooks' }).click()
  await expect(guide).toHaveCount(0)
  await expect(hooks).toBeVisible()
  await hooks.locator('.dialog-actions').getByRole('button', { name: 'Close', exact: true }).click()
  await expect(hooks).toHaveCount(0)
  await expect(settings).toBeVisible()
  await settings.locator('.channel-settings-head').getByRole('button', { name: 'Close' }).click()
  await expect(page).toHaveURL(`/w/${workspace}/c/${channel.conversationId}`)
})
