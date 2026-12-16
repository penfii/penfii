import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-086 / PFI-092: a heading chosen in the Outline or by a heading link lands below the Doc's sticky top bar (it landed
// under it, so the reader saw the next section first); the info panel collapses by keyboard and the choice is kept.
// Everything is made for the test (`e2e-pfi086-*`).
const sections = Array.from({ length: 16 }, (_, index) => `## Section ${index + 1}\n\n${'Words of this section. '.repeat(40)}`)
const CONTENT = `# Overview\n\n[Go to section 12](#section-12)\n\n${sections.join('\n\n')}\n`

async function openDoc(page: Page) {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const response = await page.request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { title: `e2e-pfi086-${randomUUID().slice(0, 8)}`, visibility: 'WORKSPACE', contentMd: CONTENT },
  })
  expect(response.status()).toBe(201)
  const { id } = await response.json() as { id: string }
  await page.goto(`/w/${workspaceId}/docs?doc=${id}`)
  await expect(page.locator('.doc-content h1')).toHaveText('Overview')
  return id
}

/** Resolves once the page has stopped scrolling: the smooth scroll ended (no change of position over ten frames). */
function scrollSettled(page: Page) {
  return page.evaluate(() => new Promise<void>((resolve) => {
    const scroller = document.querySelector('.doc-content')?.closest('.page-scroll') ?? document.scrollingElement
    let last = Number.NaN
    let still = 0
    const step = () => {
      const now = scroller?.scrollTop ?? 0
      still = now === last ? still + 1 : 0
      last = now
      if (still >= 10) resolve()
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }))
}

/** Where the scroll ends, the heading is in the window and not under the sticky bar (its top at or below the bar's bottom). */
async function expectBelowBar(page: Page, heading: Locator) {
  await scrollSettled(page)
  const place = await heading.evaluate((element) => {
    const bar = document.querySelector('.doc-topbar')?.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    return { top: box.top, bottom: box.bottom, barBottom: bar?.bottom ?? Number.NaN, window: window.innerHeight }
  })
  expect(place.top, JSON.stringify(place)).toBeGreaterThanOrEqual(place.barBottom - 0.5)
  expect(place.bottom, JSON.stringify(place)).toBeLessThanOrEqual(place.window)
}

test('a heading chosen in the Outline or by a link lands below the sticky top bar', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 })
  const id = await openDoc(page)
  const heading = page.locator('.doc-content h2', { hasText: /^Section 12$/ })
  await expect(heading).toHaveAttribute('id', `doc-${id}-section-12`)
  await page.locator('.doc-aside').getByRole('button', { name: 'Section 12', exact: true }).click()
  await expectBelowBar(page, heading)

  await page.locator('.doc-aside').getByRole('button', { name: 'Overview', exact: true }).click()
  await expect(page.locator('.doc-content h1')).toBeInViewport()
  await page.locator('.doc-content').getByRole('link', { name: 'Go to section 12' }).click()
  await expectBelowBar(page, heading)
})

test('on a narrow window the Outline opens as a sheet, closes on a pick and the heading lands below the bar', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 860 })
  await openDoc(page)
  await page.getByRole('button', { name: 'Show info panel' }).click()
  const sheet = page.getByRole('dialog')
  await sheet.getByRole('button', { name: 'Section 12', exact: true }).click()
  await expect(sheet).toHaveCount(0)
  await expectBelowBar(page, page.locator('.doc-content h2', { hasText: /^Section 12$/ }))
})

test('the info panel collapses by keyboard, gives its room to the page and stays collapsed after a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 })
  await openDoc(page)
  const content = page.locator('.doc-content')
  const before = await content.evaluate((element) => element.getBoundingClientRect().width)
  const hide = page.getByRole('button', { name: 'Hide info panel' })
  await expect(hide).toHaveAttribute('aria-expanded', 'true')
  await hide.focus()
  await page.keyboard.press('Enter')
  const show = page.getByRole('button', { name: 'Show info panel' })
  await expect(show).toBeFocused()
  await expect(show).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.doc-aside')).toHaveCount(0)
  expect(await content.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(before)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Show info panel' })).toBeVisible()
  await page.getByRole('button', { name: 'Show info panel' }).click()
  await expect(page.locator('.doc-aside')).toBeVisible()
})
