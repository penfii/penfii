import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Browser, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { buildPdf, sendWith, upload } from '../support/pdf'

// PFI-175: a PDF attachment opens in the page, read by range through the attachment's own route, with PDF.js drawing only the
// pages near the view; the file's access is asked again by every read, so a removed message takes the pages away.

const HEADERS = { 'x-penfii-client': '1' }

const pageNumbers = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.pdf-page')].filter((element) => element.querySelector('canvas')).map((element) => Number(element.getAttribute('data-page'))))
const inked = (page: Page, number: number) => page.evaluate((target) => {
  const canvas = document.querySelector<HTMLCanvasElement>(`.pdf-page[data-page="${String(target)}"] canvas`)
  if (!canvas || canvas.width < 2) return 0
  const data = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data
  let dark = 0
  for (let at = 0; data && at < data.length; at += 4) if ((data[at] ?? 255) < 100) dark += 1
  return dark
}, number)

// Firefox's warning while PDF.js receives a page from its worker as a stream (`getOperatorList`, `getTextContent`): PDF.js
// alone on an otherwise empty page gets it too, v0.7.0 did, and the pages are drawn (the pixels are read below). Only
// this message, only here.
const PDFJS_IN_FIREFOX = /^console\.warning: \[JavaScript Warning: "The execution of microtasks on this page was reordered to avoid unsafe execution\." \{file: "[^"]*" line: 0\}\]$/

/** A private channel's PDF, open in the viewer of someone who is a member of the channel; a non-member was refused first. */
async function memberReading(request: APIRequestContext, browser: Browser, { untold }: { untold: boolean }) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const channel = await owner.createChannel(workspaceId, `e2e-pdf-r-${randomUUID().slice(0, 6)}`, 'PRIVATE')
  const fileId = await upload(owner, workspaceId, 'e2e-private.pdf', buildPdf(160, 1500))
  const message = await sendWith(owner, channel.conversationId, fileId, 'private report')
  const attachment = message.attachments[0]?.id ?? ''

  // Somebody outside the channel cannot read it, whatever the viewer would do.
  const outsider = await browser.newContext()
  const stranger = await outsider.newPage()
  await logIn(stranger, accountB.email)
  const me = await stranger.request.get('/v1/me', { headers: HEADERS })
  expect(me.status()).toBe(200)
  const bravoId = ((await me.json()) as { id: string }).id
  const refused = await stranger.request.get(`/v1/attachments/${attachment}/content`, { headers: { ...HEADERS, range: 'bytes=0-0' } })
  expect([403, 404]).toContain(refused.status())

  // The same person, once a member, reads it; then the membership is taken away while the viewer is open.
  await owner.addChannelMember(channel.id, bravoId)
  if (untold) await stranger.routeWebSocket((url) => url.pathname === '/v1/ws/user', () => undefined)
  await stranger.setViewportSize({ width: 1280, height: 800 })
  await stranger.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await stranger.getByRole('button', { name: 'Preview: e2e-private.pdf' }).click()
  const dialog = stranger.getByRole('dialog', { name: 'PDF viewer' })
  await expect.poll(() => inked(stranger, 1), { timeout: 30_000 }).toBeGreaterThan(200)
  return { owner, channel, bravoId, outsider, stranger, dialog }
}

test.describe('PFI-175: PDF preview', () => {
  test.beforeEach(({ browserName, allowProblem }) => {
    if (browserName === 'firefox') allowProblem(PDFJS_IN_FIREFOX)
  })

  test('opens from a chat attachment, draws real pages near the view only, pages and zooms, and closes the way a viewer should', async ({ page, request }) => {
    test.setTimeout(240_000)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const channel = await owner.createChannel(workspaceId, `e2e-pdf-${randomUUID().slice(0, 6)}`)
    const pdf = buildPdf(120, 1500)
    const fileId = await upload(owner, workspaceId, 'e2e-report.pdf', pdf)
    await sendWith(owner, channel.conversationId, fileId, 'the report')

    await logIn(page, accountA.email)
    await page.setViewportSize({ width: 1280, height: 800 })
    const ranges: number[] = []
    let bytesRead = 0
    page.on('response', (response) => {
      if (!/\/v1\/attachments\/[^/]+\/content/.test(response.url()) || !response.request().headers().range) return
      ranges.push(response.status())
      bytesRead += Number(response.headers()['content-length'] ?? 0)
    })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const open = page.getByRole('button', { name: 'Preview: e2e-report.pdf' })
    await expect(open).toBeVisible()
    // A separate, named download stays on the card, and the card names the kind.
    await expect(page.getByRole('link', { name: 'Download: e2e-report.pdf' })).toBeVisible()
    await open.focus()
    await open.click()

    const dialog = page.getByRole('dialog', { name: 'PDF viewer' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('toolbar')).toBeVisible()
    // Page 1 is drawn with real ink, on a desktop it starts as a whole page.
    await expect.poll(() => inked(page, 1), { timeout: 30_000 }).toBeGreaterThan(200)
    await expect(dialog.getByRole('button', { name: 'Fit page' })).toHaveAttribute('aria-pressed', 'true')
    expect((await pageNumbers(page)).length).toBeLessThanOrEqual(3)
    // The file is read by range, never as one whole body.
    expect(ranges.length).toBeGreaterThan(0)
    expect(ranges.every((status) => status === 206)).toBe(true)
    // ...and what the first page needed is a small part of the file, not the file.
    expect(bytesRead).toBeGreaterThan(0)
    expect(bytesRead).toBeLessThan(pdf.length / 2)

    // Go far: the far page is drawn, the first is released, and no more than a few canvases exist.
    const number = dialog.getByRole('textbox', { name: 'Page number' })
    await number.fill('95')
    await number.press('Enter')
    await expect(number).toHaveValue('95')
    await expect.poll(() => inked(page, 95), { timeout: 30_000 }).toBeGreaterThan(200)
    expect(await pageNumbers(page)).not.toContain(1)
    expect((await pageNumbers(page)).length).toBeLessThanOrEqual(5)

    // Zoom keeps the page, and the zoomed page may scroll sideways.
    const before = await dialog.locator('.pdf-zoom').textContent()
    await dialog.getByRole('button', { name: 'Zoom in' }).click()
    await dialog.getByRole('button', { name: 'Zoom in' }).click()
    await expect(dialog.locator('.pdf-zoom')).not.toHaveText(before ?? '')
    await expect(number).toHaveValue('95')
    await expect.poll(() => inked(page, 95), { timeout: 30_000 }).toBeGreaterThan(200)
    await dialog.getByRole('button', { name: 'Fit width' }).click()
    await expect(dialog.getByRole('button', { name: 'Fit width' })).toHaveAttribute('aria-pressed', 'true')

    // Only the pages scroll: the toolbar and the title stay where they are.
    const toolbarTop = await dialog.getByRole('toolbar').evaluate((element) => element.getBoundingClientRect().top)
    await dialog.locator('.pdf-scroll').evaluate((element) => { element.scrollTop += 400 })
    expect(await dialog.getByRole('toolbar').evaluate((element) => element.getBoundingClientRect().top)).toBe(toolbarTop)
    expect(await page.evaluate(() => document.scrollingElement?.scrollTop ?? 0)).toBe(0)

    // Escape ends a page number being typed; the next one closes the viewer and the focus is back on the card.
    await number.fill('7')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await expect(number).not.toHaveValue('7')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(open).toBeFocused()
  })

  test('the status line never changes the size of the pages, so Fit page draws a page once and settles', async ({ page, request }) => {
    // On the NAS the status line grew by a pixel while it said "Drawing page 1…" (its font's line was taller than the
    // line's minimum height): the page column shrank, Fit page gave another scale, the page was drawn again, and the text
    // came back, without end (52 % and 53 % in turn). A tall line here makes any such growth visible on every font.
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const channel = await owner.createChannel(workspaceId, `e2e-pdf-status-${randomUUID().slice(0, 6)}`)
    const fileId = await upload(owner, workspaceId, 'e2e-status.pdf', buildPdf(3, 200))
    await sendWith(owner, channel.conversationId, fileId, 'the status check')

    await logIn(page, accountA.email)
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    await page.addStyleTag({ content: '.pdf-status { font-size: 1.4rem !important; line-height: 3 !important; }' })
    await page.evaluate(() => {
      const seen: Array<[string, number]> = []
      Object.assign(window, { pdfStatusSeen: seen })
      new MutationObserver(() => {
        const status = document.querySelector('.pdf-status')
        const pages = document.querySelector('.pdf-scroll')
        if (!status || !pages) return
        const now: [string, number] = [status.textContent ?? '', pages.clientHeight]
        const last = seen.at(-1)
        if (!last || last[0] !== now[0] || last[1] !== now[1]) seen.push(now)
      }).observe(document.body, { subtree: true, childList: true, characterData: true })
    })
    await page.getByRole('button', { name: 'Preview: e2e-status.pdf' }).click()
    const dialog = page.getByRole('dialog', { name: 'PDF viewer' })
    await expect.poll(() => inked(page, 1), { timeout: 30_000 }).toBeGreaterThan(200)
    await expect(dialog.getByRole('status')).toHaveText('')
    const seen = await page.evaluate(() => (window as unknown as { pdfStatusSeen: Array<[string, number]> }).pdfStatusSeen)
    expect(seen.some(([text]) => text !== ''), JSON.stringify(seen)).toBe(true)
    expect(new Set(seen.map(([, height]) => height)).size, JSON.stringify(seen)).toBe(1)
  })

  test('on a phone it starts at the width of the page and the system Back closes it', async ({ page, request }) => {
    test.setTimeout(180_000)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const channel = await owner.createChannel(workspaceId, `e2e-pdf-m-${randomUUID().slice(0, 6)}`)
    const fileId = await upload(owner, workspaceId, 'e2e-phone.pdf', buildPdf(6, 50))
    await sendWith(owner, channel.conversationId, fileId, 'phone')
    await logIn(page, accountA.email)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const url = page.url()
    await page.getByRole('button', { name: 'Preview: e2e-phone.pdf' }).click()
    const dialog = page.getByRole('dialog', { name: 'PDF viewer' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Fit width' })).toHaveAttribute('aria-pressed', 'true')
    await expect(dialog.getByText('Page 1 of 6')).toBeVisible()
    await expect.poll(() => inked(page, 1), { timeout: 30_000 }).toBeGreaterThan(50)
    // 44 px targets (Firefox measures one as 43.999996: float rounding, far below a pixel).
    for (const name of ['Previous page', 'Next page', 'Zoom in', 'Zoom out']) {
      const box = await dialog.getByRole('button', { name }).boundingBox()
      expect(box?.width ?? 0, name).toBeGreaterThanOrEqual(43.99)
      expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(43.99)
    }
    await page.goBack()
    await expect(dialog).toHaveCount(0)
    expect(page.url()).toBe(url)
  })

  // Only the user socket tells a tab that its access changed (PFI-241 then closes the viewer, see the next test). Here it
  // stays silent, as while it is down: the viewer learns at the next page that needs the file.
  test('a member removed from the channel while reading loses the pages and the download at the next page that needs the file, and a stranger cannot read the bytes at all', async ({ request, browser }) => {
    test.setTimeout(240_000)
    const { owner, channel, bravoId, outsider, stranger, dialog } = await memberReading(request, browser, { untold: true })
    await owner.removeChannelMember(channel.id, bravoId)
    const number = dialog.getByRole('textbox', { name: 'Page number' })
    await number.fill('150')
    await number.press('Enter')
    await expect(dialog.getByRole('alert')).toContainText('can no longer be opened', { timeout: 60_000 })
    await expect(stranger.locator('.pdf-page')).toHaveCount(0)
    await expect(dialog.getByRole('link', { name: /Download/ })).toHaveCount(0)
    await expect(dialog.getByRole('toolbar')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close' }).click()
    await expect(dialog).toHaveCount(0)
    await outsider.close()
  })

  test('a member removed from the channel while reading has the viewer closed as soon as the tab is told, over a screen that says why', async ({ request, browser }) => {
    test.setTimeout(240_000)
    const { owner, channel, bravoId, outsider, stranger, dialog } = await memberReading(request, browser, { untold: false })
    await owner.removeChannelMember(channel.id, bravoId)
    await expect(dialog).toHaveCount(0)
    await expect(stranger.locator('.pdf-page')).toHaveCount(0)
    await expect(stranger.getByRole('link', { name: /Download/ })).toHaveCount(0)
    await expect(stranger.getByRole('heading', { name: 'This conversation cannot be opened' })).toBeVisible()
    await outsider.close()
  })
})
