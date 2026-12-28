import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, call } from '../support/api'
import { CUT_SOCKET, cuttableSockets } from '../support/sockets'

/*
 * PFI-271 scenario 8 (PFI-280 + 255 + 267 + 272): a reply edit left by a closed tab is on offer while the thread is
 * widened, closed, opened again and the connection is lost, on a desktop and then on a phone. What was offered and
 * typed, the focus and the place read stay, and the connection status moves no composer.
 */
/** The text of the first message of the main list that is wholly in view. */
const firstSeen = (page: Page) => page.locator('.conversation > .column:not(.thread-column) .scroller').evaluate((node) => {
  const top = node.getBoundingClientRect().top
  return [...node.querySelectorAll('article')].find((article) => article.getBoundingClientRect().top >= top)?.textContent?.match(/Message \d+\./)?.[0]
})

for (const [name, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
  test(`an offered reply edit, what was typed and the place read stay through layout and connection changes: ${name}`, async ({ page, request, watchPage, allowProblem }) => {
    const desktop = name === 'desktop'
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `e2e-layout-${randomUUID().slice(0, 6)}`)
    const send = async (bodyMd: string, threadRootId: string | null = null) =>
      (await call<{ id: string }>(request, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd, threadRootId })).id
    for (let at = 0; at < 15; at += 1) await send(`Message ${String(at)}. ${'A sentence long enough to be wrapped. '.repeat(3)}`)
    const root = await send('the root of the thread')
    for (let at = 15; at < 30; at += 1) await send(`Message ${String(at)}. ${'A sentence long enough to be wrapped. '.repeat(3)}`)
    await send('a reply to be rewritten', root)
    const chat = `/w/${workspaceId}/c/${channel.conversationId}`
    const thread = `${chat}/t/${root}`

    await page.setViewportSize({ width, height })
    await logIn(page, accountA.email)
    await page.goto(thread)
    const reply = page.locator('.thread-column').getByRole('article').filter({ hasText: 'a reply to be rewritten' })
    await reply.hover()
    await reply.getByRole('button', { name: 'Message actions' }).click()
    await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
    await page.locator('.thread-column .edit-box textarea').fill('a half rewritten reply')
    await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((key) => key.includes('keptEdit')))).toBe(true)
    const context = page.context()
    await page.close()

    const next = await context.newPage()
    watchPage(next)
    await next.setViewportSize({ width, height })
    await next.clock.install()
    // The conversation's socket and the person's: both are taken.
    const connection = await cuttableSockets(context, /\/v1\/ws/)
    const column = next.locator('.thread-column')
    const offered = column.getByRole('button', { name: 'Continue editing' })
    const main = next.locator('.conversation > .column:not(.thread-column) > .composer').getByRole('textbox')
    const typed = column.locator('.composer textarea')
    const scroller = next.locator('.conversation > .column:not(.thread-column) .scroller')
    const rootRow = scroller.getByRole('article').filter({ hasText: 'the root of the thread' })

    await next.goto(chat)
    await main.fill('typed in the channel')
    // The reader goes up to the message the thread hangs from.
    await rootRow.evaluate((node) => node.scrollIntoView({ block: 'center' }))
    const read = await firstSeen(next)
    const openThread = async () => {
      await rootRow.hover()
      await rootRow.getByRole('link', { name: /repl/i }).first().click()
      await expect(offered).toBeVisible()
    }
    await openThread()
    await typed.fill('typed in the thread')

    if (desktop) {
      const handle = next.getByRole('separator', { name: /thread width/i })
      await handle.focus()
      await handle.press('End')
      await expect(handle).toBeFocused()
      await expect(handle).toHaveAttribute('aria-valuenow', (await handle.getAttribute('aria-valuemax'))!)
      await expect(offered).toBeVisible()
      await expect(typed).toHaveValue('typed in the thread')
      await expect(rootRow).toBeInViewport()
    }
    await column.locator('.thread-close').click()
    await expect(column).toHaveCount(0)
    await expect(main).toHaveValue('typed in the channel')
    await expect(rootRow).toBeInViewport()
    if (!desktop) expect(await firstSeen(next), 'the place read').toBe(read)
    expect(await next.evaluate(() => document.activeElement !== document.body), 'the focus is somewhere after closing').toBe(true)
    await openThread()
    await expect(typed).toHaveValue('typed in the thread')

    await typed.focus()
    const composer = column.locator('.composer')
    const before = (await composer.boundingBox())!
    allowProblem(CUT_SOCKET)
    await connection.cut()
    await next.clock.runFor(6_000)
    const status = next.locator('.connection-pill').filter({ visible: true })
    await expect(status.filter({ hasText: /Reconnecting/ }).or(next.locator('.connection-pill.is-reconnecting').filter({ visible: true })).first()).toBeVisible()
    expect(await composer.boundingBox(), 'the status moves no composer').toEqual(before)
    await expect(typed).toBeFocused()
    await expect(typed).toHaveValue('typed in the thread')
    await expect(offered).toBeVisible()
    await connection.restore(next)
    expect(await composer.boundingBox()).toEqual(before)
    await expect(typed).toBeFocused()

    await offered.click()
    await expect(column.locator('.edit-box textarea')).toHaveValue('a half rewritten reply')
  })
}
