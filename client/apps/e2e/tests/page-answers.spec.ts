import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * A guard against a page that stops answering: a layout or effect loop in one engine freezes the page's main thread, and the
 * browser then answers nothing (found in WebKit on Settings -> Notifications). Every settings page and every main screen is
 * opened, and the page must answer a trivial question within a few seconds, in each engine.
 */
const ANSWER_MS = 5_000

async function answers(page: Page, what: string) {
  const answered = await Promise.race([
    page.evaluate(() => document.body.innerText.length).then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ANSWER_MS)),
  ])
  expect(answered, `${what} answers within ${ANSWER_MS / 1000} s`).toBe(true)
}

// The fixture blocks service workers; this guard lets them register, as a real browser does: Settings -> Notifications froze WebKit
// only with one (the push hook asked the browser for its subscription).
test.use({ serviceWorkers: 'allow' })

test('every settings page and main screen answers, in English and in Korean', async ({ page, request }) => {
  test.setTimeout(300_000)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-answers ${randomUUID().slice(0, 6)}`)
  await api.createTicket(project.id, 'A ticket')
  const doc = await api.createDoc(workspaceId, `e2e-answers doc ${randomUUID().slice(0, 6)}`)
  const channel = await api.createChannel(workspaceId, `e2e-answers-${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)

  const w = `/w/${workspaceId}`
  const p = `${w}/projects/${project.id}`
  // The settings pages are the entries of the settings navigation, as it lists them for this person.
  await page.goto(`${w}/settings`)
  // Not the first heading: Home stays on screen behind the settings window while that loads (PFI-243).
  await expect(page.getByRole('dialog', { name: 'Settings' }).getByRole('link', { name: 'Notifications' })).toBeVisible()
  const settings = await page.evaluate(() => [...new Set([...document.querySelectorAll<HTMLAnchorElement>('a[href*="/settings"]')].map((link) => new URL(link.href).pathname))])
  expect(settings.length, 'the settings navigation lists pages').toBeGreaterThan(5)
  expect(settings.some((path) => path.endsWith('/settings/notifications')), 'it lists Notifications').toBe(true)

  const screens = [
    ...settings,
    w, `${w}/inbox`, `${w}/c/${channel.conversationId}`, `${w}/projects`, p, `${p}/work?layout=board`, `${p}/work?layout=list`, `${p}/work?layout=table`,
    `${p}/planning`, `${p}/timeline`, `${p}/timeline?mode=calendar`, `${p}/settings`, `${p}/workflow`, `${w}/automation`, `${w}/docs`, `${w}/docs?doc=${doc.id}`,
    `${w}/search?q=ticket`, `${w}/directory`, `${w}/teams`,
  ]
  // Korean as well as English: the text breaks differently there (word-break), and a layout loop can need one of them. The sign-in
  // is in English (its fields are found by their English labels); the app's language is then switched.
  for (const locale of ['en-US', 'ko-KR'] as const) {
    await page.evaluate((value) => localStorage.setItem('penfii.locale', value), locale)
    for (const path of screens) {
      await page.goto(path, { waitUntil: 'load' })
      // A frozen page does not take long to show: a second is enough for a loop to start.
      await page.waitForTimeout(1_000)
      await answers(page, `${locale} ${path}`)
    }
  }
})
