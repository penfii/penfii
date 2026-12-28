import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-3-O-1: the session ends by itself and somebody signs in on the page, without a reload. The same person finds the
// failed message with its text and file; another person finds nothing of it.
/** The sign-in form the app has taken the person to; `logIn` would load the page anew. */
async function signInHere(page: Page, email: string) {
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(passwordFor(email))
  await page.getByRole('button', { name: 'Log in' }).click()
  await expect(page).not.toHaveURL(/\/login/)
}

for (const who of ['the same person', 'another person'] as const) {
  test(`${who} signs in on the page after the session ended`, async ({ page, request, allowProblem }) => {
    allowProblem(/502|401/)
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const tag = randomUUID().slice(0, 6)
    const channel = await api.createChannel(workspaceId, `e2e-again-${tag}`)
    const url = `/w/${workspaceId}/c/${channel.conversationId}`
    await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
    })
    await logIn(page, accountA.email)
    await page.goto(url)
    const box = page.getByRole('textbox', { name: /message/i }).last()
    const composer = page.locator('.composer').last()
    const failed = page.locator('.message.outgoing-failed')
    await composer.locator('input[type=file]').setInputFiles({ name: `again-${tag}.txt`, mimeType: 'text/plain', buffer: Buffer.from('kept') })
    await expect(composer).toContainText(`again-${tag}.txt`)
    await box.fill(`still here ${tag}`)
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
    await box.press('ControlOrMeta+Enter')
    await expect(failed).toBeVisible()

    // The session is gone; the next request of the page finds out and the app shows its sign-in page.
    await page.context().clearCookies()
    await box.press('ControlOrMeta+Enter')
    await expect(page).toHaveURL(/\/login/)

    await signInHere(page, who === 'the same person' ? accountA.email : accountB.email)
    // Inside the app, without a load of the page.
    await page.evaluate((to) => {
      history.pushState({}, '', to)
      dispatchEvent(new PopStateEvent('popstate'))
    }, url)
    await expect(page.getByRole('heading', { name: `# e2e-again-${tag}` })).toBeVisible()
    if (who === 'the same person') {
      await expect(failed).toContainText(`still here ${tag}`)
      await expect(box).toHaveValue(`still here ${tag}`)
      await expect(composer).toContainText(`again-${tag}.txt`)
    } else {
      // Not a member of the channel yet: there is a box once they are.
      await page.getByRole('button', { name: 'Join', exact: true }).click()
      await expect(box).toHaveValue('')
      await expect(failed).toHaveCount(0)
      await expect(page.getByText(`still here ${tag}`)).toHaveCount(0)
      await expect(composer).not.toContainText(`again-${tag}.txt`)
      expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('penfii.outbox')))).toEqual([])
    }
  })
}
