import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { fitScaledWindow, scaledProject } from '../support/scaled'
import { expect, test } from '../support/test'

/**
 * PFI-115, WCAG 2.2 2.4.11 (focus not obscured) in the scaled browsers: walking the Ticket detail with the Tab key, in its read view and
 * with the description in edit mode, the browser brings each focused control into view on its own, and each is then inside the window and
 * is the thing at its own centre, not hidden under a sticky header, the pinned comment box or another layer. Real scaling in Chromium and
 * Firefox, a labelled substitute in WebKit (see `support/scaled.ts`).
 */
test('keyboard focus in the Ticket detail is never under a sticky bar or another layer', async ({ page, request }, info) => {
  test.slow()
  const { real, engine, scale } = scaledProject(info)
  info.annotations.push({ type: 'scaling', description: real ? `${engine} started at a real device-pixel scale of ${scale}` : `${engine}: SUBSTITUTE (CSS size + DPR from the context)` })
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi115-focus-${randomUUID().slice(0, 5)}`)
  const ticket = await api.createTicket(project.id, 'A Ticket to walk with the keyboard')
  const long = Array.from({ length: 12 }, (_, index) => `Paragraph ${index + 1} of the description, long enough to need scrolling.`).join('\n\n')
  const saved = await request.fetch(`/v1/tickets/${ticket.id}`, { method: 'PATCH', headers: { 'x-penfii-client': '1', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, data: { expectedRevision: ticket.revisionNo, descriptionMd: long } })
  expect(saved.ok(), await saved.text()).toBe(true)
  await logIn(page, accountA.email)
  await fitScaledWindow(page, info)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = page.locator('aside.ticket-panel')
  await expect(panel).toBeVisible()
  await page.waitForLoadState('networkidle')

  async function walk(label: string): Promise<string[]> {
    const hidden: string[] = []
    let stops = 0
    for (let step = 0; step < 30; step += 1) {
      await page.keyboard.press('Tab')
      const stop = await page.evaluate(async () => {
        // The browser scrolls the focused control into view on its own (WebKit a frame or two later): measure when it has settled.
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const active = document.activeElement
        const container = document.querySelector('aside.ticket-panel')
        if (!active || !container || !container.contains(active)) return null
        const box = active.getBoundingClientRect()
        const inside = box.width > 0 && box.height > 0 && box.right > 0 && box.left < window.innerWidth && box.bottom > 0 && box.top < window.innerHeight
        const x = Math.min(Math.max(box.x + box.width / 2, 1), window.innerWidth - 1)
        const y = Math.min(Math.max(box.y + box.height / 2, 1), window.innerHeight - 1)
        const top = document.elementFromPoint(x, y)
        const covered = top !== null && !active.contains(top) && !top.contains(active)
        return { name: `${active.tagName.toLowerCase()} "${(active.getAttribute('aria-label') ?? active.textContent ?? '').trim().slice(0, 28)}"`, ok: inside && !covered, why: inside ? `covered by ${top?.tagName.toLowerCase()}.${String(top?.getAttribute('class') ?? '').split(' ')[0]}` : 'outside the window' }
      })
      if (!stop) break
      stops += 1
      if (!stop.ok) hidden.push(`${label}: ${stop.name} ${stop.why}`)
    }
    expect(stops, `${label}: the walk reached controls`).toBeGreaterThan(3)
    return hidden
  }

  await panel.getByRole('heading', { level: 2 }).focus()
  const reading = await walk('reading')
  await panel.getByRole('button', { name: 'Edit description' }).evaluate((element) => element.scrollIntoView({ block: 'center' }))
  await panel.getByRole('button', { name: 'Edit description' }).click()
  await expect(panel.getByRole('button', { name: 'Cancel edit' })).toBeVisible()
  await panel.getByRole('textbox', { name: /description/i }).first().focus()
  const editing = await walk('editing')
  expect([...reading, ...editing], 'focused controls that are covered or outside the window').toEqual([])
})
