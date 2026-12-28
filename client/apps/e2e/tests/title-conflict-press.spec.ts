import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// With a title conflict shown and the focus back in the title, the first press of a button of the conflict has to work:
// leaving the field must not send the refused title again, which disabled the buttons under that press.

test.use({ hasTouch: true })

const PRESS: Record<string, (page: Page, field: Locator, button: Locator) => Promise<void>> = {
  mouse: async (_page, _field, button) => button.click(),
  touch: async (_page, _field, button) => button.tap(),
  keyboard: async (page, field, button) => {
    // The conflict is above the title: back from the field to the button.
    for (let step = 0; step < 6 && !(await button.evaluate((element) => element === document.activeElement)); step += 1) await page.keyboard.press('Shift+Tab')
    await expect(button).toBeFocused()
    await expect(field).not.toBeFocused()
    await page.keyboard.press('Enter')
  },
}

for (const [how, press] of Object.entries(PRESS)) {
  test(`the first ${how} press answers a title conflict while the title has the focus`, async ({ page, request, allowProblem }) => {
    // The refusals are provoked: the save over a newer title.
    allowProblem(/^409 PATCH \S+\/v1\/tickets\//)
    allowProblem(/status of 409/)
    const owner = await apiAs(request, accountA.email)
    const workspaceId = await owner.workspaceId()
    const project = await owner.createProject(workspaceId, `QA press ${randomUUID().slice(0, 5)}`)
    const headers = () => ({ 'x-penfii-client': '1', 'idempotency-key': randomUUID() })
    const created = await request.post(`/v1/projects/${project.id}/tickets`, { headers: headers(), data: { title: 'First' } })
    expect(created.ok(), await created.text()).toBe(true)
    const ticket = (await created.json()) as { id: string; revisionNo: number }
    const stored = async () => (await (await request.get(`/v1/tickets/${ticket.id}`, { headers: headers() })).json()) as { title: string; revisionNo: number }

    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const title = page.getByRole('textbox', { name: 'Title' })
    const conflict = page.getByRole('alert', { name: 'Someone else changed this ticket first' })
    let sent = 0
    page.on('request', (made) => { if (made.method() === 'PATCH' && made.url().endsWith(`/v1/tickets/${ticket.id}`)) sent += 1 })

    for (const [index, answer] of (['Re-apply on latest', 'Discard mine…'] as const).entries()) {
      const mine = `Mine ${String(index)}`
      const theirs = `Theirs ${String(index)}`
      await title.click()
      await title.fill(mine)
      const renamed = await request.patch(`/v1/tickets/${ticket.id}`, { headers: headers(), data: { expectedRevision: (await stored()).revisionNo, title: theirs } })
      expect(renamed.ok(), await renamed.text()).toBe(true)
      await expect(page.getByRole('heading', { name: new RegExp(theirs) })).toBeVisible()
      await title.press('Enter')
      await expect(conflict).toBeVisible()
      await title.click()
      await expect(title).toBeFocused()
      const before = sent
      await press(page, title, conflict.getByRole('button', { name: answer }))
      if (answer === 'Discard mine…') {
        await press(page, title, conflict.getByRole('button', { name: 'Discard my changes and load the latest' }))
      }
      await expect(conflict).toHaveCount(0)
      const after = answer === 'Discard mine…' ? theirs : mine
      await expect(title).toHaveValue(after)
      expect((await stored()).title).toBe(after)
      // Only the re-apply itself was sent; leaving the field sent nothing.
      expect(sent - before).toBe(answer === 'Discard mine…' ? 0 : 1)
    }
  })
}
