import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// Checks of the phone and narrow layouts that are worth running in each engine (PFI-228, 267, 280).

const WRITE = { 'x-penfii-client': '1' }
const overflow = () => document.documentElement.scrollWidth - document.documentElement.clientWidth

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })

  test('a message sent while offline is kept, and the screen still works after reconnecting', async ({ page, request, context, allowProblem }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `e2e-offline-${randomUUID().slice(0, 6)}`)
    await logIn(page, accountA.email)
    // The composer is there before the history is: going offline then fails that read in words of the engine's own
    // (WebKit: "internal error"), which is not what this test is about.
    const history = page.waitForResponse((response) => response.url().includes(`/conversations/${channel.conversationId}/messages`) && response.ok())
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    await history
    const box = page.locator('.composer textarea')
    await expect(box).toBeVisible()
    // Each engine words a request and a socket that cannot be made in its own way.
    allowProblem(/ERR_INTERNET_DISCONNECTED|WebSocket|ws:\/\/|Failed to fetch|Load failed|NetworkError|network connection|offline/i)
    await context.setOffline(true)
    await box.fill('written with no connection')
    await page.locator('.composer').getByRole('button', { name: 'Send', exact: true }).click()
    // The row that says the send failed is where the text is kept when it left the box.
    await expect(page.getByText('written with no connection').or(page.locator('.composer textarea').filter({ hasText: 'written with no connection' })).first()).toBeVisible()
    await context.setOffline(false)
    // What could not be downloaded without a connection is downloaded once there is one: Markdown is drawn, not typed.
    await page.locator('.composer textarea').fill('**after reconnecting**')
    await page.locator('.composer').getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.locator('.message-text strong').filter({ hasText: 'after reconnecting' })).toBeVisible()
    await expect(page.locator('.composer textarea')).toBeVisible()
  })

  test('the selection bar holds its note inside the screen', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e-select ${randomUUID().slice(0, 6)}`)
    await api.createTicket(project.id, 'Not finished')
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work`)
    await page.getByRole('button', { name: 'Table', exact: true }).click()
    await page.getByRole('button', { name: 'Select', exact: true }).click()
    await page.getByRole('checkbox').first().check()
    const bar = page.locator('.phone-bulk')
    const note = bar.getByRole('note')
    await expect(note).toBeInViewport({ ratio: 1 })
    expect((await note.boundingBox())!.x).toBeGreaterThan(0)
    expect(await page.evaluate(overflow)).toBeLessThanOrEqual(0)
  })
})

test('a wide table and a long code line scroll inside the message, also at the widths of 200 and 400 % zoom', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-wide-${randomUUID().slice(0, 6)}`)
  const columns = Array.from({ length: 14 }, (_, n) => `column${String(n)}`)
  const body = `| ${columns.join(' | ')} |\n|${'---|'.repeat(14)}\n| ${columns.join(' | ')} |\n\n\`\`\`\n${'x'.repeat(400)}\n\`\`\`\n\nlast line`
  const sent = await request.post(`/v1/conversations/${channel.conversationId}/messages`, { headers: { ...WRITE, 'idempotency-key': randomUUID() }, data: { bodyMd: body } })
  expect(sent.ok(), await sent.text()).toBe(true)
  await logIn(page, accountA.email)
  // A 1280 px window zoomed to 200 % and 400 % lays the page out at 640 and 320 px.
  for (const width of [1280, 640, 320]) {
    await page.setViewportSize({ width, height: 700 })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    await expect(page.getByText('last line')).toBeVisible()
    expect(await page.evaluate(overflow), `at ${String(width)} px`).toBeLessThanOrEqual(0)
    for (const block of ['.message-text table', '.message-text pre']) {
      const box = (await page.locator(block).boundingBox())!
      expect(box.x + Math.min(box.width, await page.locator(block).evaluate((element) => element.parentElement!.clientWidth)), `${block} at ${String(width)} px`).toBeLessThanOrEqual(width + 1)
    }
  }
})
