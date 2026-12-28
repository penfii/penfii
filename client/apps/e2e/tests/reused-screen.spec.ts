import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// A Back jump over several entries goes straight from one channel's or Project's form to the same form of another one,
// without a screen in between. What was typed for the first must not be there to be saved into the second.

const length = (page: Page) => page.evaluate(() => history.length)

/** Back `entries` steps at once, discarding if the app asks about what is unsaved. */
async function jumpBack(page: Page, entries: number) {
  await page.evaluate((n) => history.go(-n), entries)
  const discard = page.getByRole('button', { name: 'Discard' })
  if (await discard.waitFor({ timeout: 1500 }).then(() => true, () => false)) await discard.click()
}

test('the name of a webhook being made does not move to the channel jumped to', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const id = randomUUID().slice(0, 6)
  const first = await api.createChannel(workspaceId, `e2e-jump-a-${id}`)
  const second = await api.createChannel(workspaceId, `e2e-jump-b-${id}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${first.conversationId}`)
  const openSettings = async (name: string) => {
    const link = page.getByRole('link', { name })
    // The other specs of a run add channels to this workspace, and the list folds the ones past its limit away.
    const more = page.getByRole('button', { name: /^Show \d+ more channels$/ }).first()
    await expect(link.or(more).first()).toBeVisible()
    if (!(await link.isVisible())) await more.click()
    await link.click()
    await link.hover()
    await page.locator('.conv-slot', { has: link }).getByRole('button', { name: 'Channel settings' }).click()
    await expect(page.getByRole('dialog', { name: 'Channel settings' })).toContainText(name)
  }
  await openSettings(first.name)
  const start = await length(page)
  await page.keyboard.press('Escape')
  await openSettings(second.name)
  const steps = (await length(page)) - start
  await page.getByRole('button', { name: 'Manage webhooks' }).click()
  const webhooks = page.getByRole('dialog', { name: 'Incoming webhooks' })
  const name = webhooks.getByRole('textbox', { name: 'Name' })
  await name.first().fill(`for b ${id}`)
  await jumpBack(page, steps)
  await expect(page.getByRole('dialog', { name: 'Channel settings' }).locator('header p')).toHaveText(`# ${first.name}`)
  if (await name.count()) await expect(name.first()).not.toHaveValue(`for b ${id}`)
})

const forms = [
  {
    what: 'a label group name in the settings',
    view: 'settings',
    write: (page: Page) => page.getByRole('textbox', { name: 'Group name' }),
    open: async () => undefined,
  },
  {
    what: 'the name of a view being saved on the board',
    view: 'work?priority=HIGH',
    write: (page: Page) => page.getByRole('textbox', { name: 'View name' }),
    open: (page: Page) => page.getByRole('button', { name: 'Save view' }).click(),
  },
  {
    what: 'the name of a Milestone being created',
    view: 'planning',
    write: (page: Page) => page.getByRole('textbox', { name: 'Milestone name' }),
    open: async (page: Page) => {
      await page.getByRole('tab', { name: 'Milestones' }).click()
      await page.getByRole('button', { name: 'Create a Milestone' }).click()
    },
  },
]

for (const form of forms) {
  test(`${form.what} does not move to the Project jumped to`, async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const id = randomUUID().slice(0, 6)
    const first = await api.createProject(workspaceId, `QA jump a ${id}`)
    const second = await api.createProject(workspaceId, `QA jump b ${id}`)
    await logIn(page, accountA.email)
    // As a person goes about: the app's own navigation, so the entries are the router's own.
    const go = async (to: string) => {
      await page.evaluate((path) => {
        history.pushState({ idx: ((history.state as { idx?: number } | null)?.idx ?? 0) + 1, key: path }, '', path)
        dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
      }, to)
    }
    const at = (projectId: string) => `/w/${workspaceId}/projects/${projectId}/${form.view}`
    await page.goto(at(first.id))
    await expect(page.getByText(`QA jump a ${id}`).first()).toBeVisible()
    const start = await length(page)
    await go(`/w/${workspaceId}/projects/${second.id}`)
    await expect(page.getByText(`QA jump b ${id}`).first()).toBeVisible()
    await go(at(second.id))
    const steps = (await length(page)) - start
    await form.open(page)
    await form.write(page).fill(`for b ${id}`)
    await jumpBack(page, steps)
    await expect(page).toHaveURL(new RegExp(first.id))
    await expect(page.getByText(`QA jump a ${id}`).first()).toBeVisible()
    if (await form.write(page).count()) await expect(form.write(page)).not.toHaveValue(`for b ${id}`)
  })
}
