import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA, passwordFor } from '../support/accounts'
import { Api, apiAs, signedInContext, callStatus } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

// The archive and trash screen (PFI-194) and the irreversible flows behind it (PFI-170 Project purge, PFI-192 Ticket
// purge hold, PFI-193 Doc restore) in the real app. Everything is made for the test (`e2e-screen-*`); what a test leaves
// is moved to the trash at the end (nothing can be deleted through the API without a purge).
const HEADERS = { 'x-penfii-client': '1' }

const test = watchedTest.extend<{
  kit: {
    api: Api
    request: APIRequestContext
    workspace: string
    tag: string
    project: (suffix: string) => Promise<{ id: string; name: string }>
    ticket: (projectId: string, title: string) => Promise<{ id: string; key: string; title: string }>
    command: (path: string, name: string) => Promise<number>
    doc: (title: string) => Promise<{ id: string; title: string }>
  }
}>({
  kit: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-screen-${randomUUID().slice(0, 6)}`
    const projects: string[] = []
    const docs: string[] = []
    try {
      await provide({
        api,
        request,
        workspace,
        tag,
        project: async (suffix) => {
          const name = `${tag} ${suffix}`
          const created = await api.createProject(workspace, name)
          projects.push(created.id)
          return { id: created.id, name }
        },
        ticket: async (projectId, title) => {
          const made = await api.createTicket(projectId, `${tag} ${title}`)
          return { id: made.id, key: made.key, title: `${tag} ${title}` }
        },
        command: async (path, name) => (await callStatus(request, 'POST', `${path}/commands/${name}`, {})).status,
        doc: async (title) => {
          const made = await api.createDoc(workspace, `${tag} ${title}`)
          docs.push(made.id)
          return { id: made.id, title: `${tag} ${title}` }
        },
      })
    } finally {
      if (page.url() !== 'about:blank') await page.goto('about:blank')
      for (const id of docs) {
        await callStatus(request, 'DELETE', `/v1/docs/${id}`)
        await callStatus(request, 'POST', `/v1/docs/${id}/purge`)
      }
      for (const id of projects) await callStatus(request, 'POST', `/v1/projects/${id}/commands/trash`, {})
      await request.post('/v1/session/logout', { headers: HEADERS })
    }
  },
})

const screen = (workspace: string) => `/w/${workspace}/settings/space-trash`

async function findOnScreen(page: Page, text: string) {
  await page.getByRole('searchbox', { name: 'Search by name' }).fill(text)
}

const row = (page: Page, name: string | RegExp) => page.locator('.life-trash-list > li').filter({ hasText: name })

test.describe('the archive and trash screen', () => {
  test('has two tabs with counts, narrows by kind, and its row menu works by keyboard', async ({ page, kit }) => {
    const trashedProject = await kit.project('trashed project')
    const archivedProject = await kit.project('archived project')
    const holder = await kit.project('holds a ticket')
    const ticket = await kit.ticket(holder.id, 'trashed ticket')
    expect(await kit.command(`/v1/projects/${trashedProject.id}`, 'trash')).toBeLessThan(300)
    expect(await kit.command(`/v1/projects/${archivedProject.id}`, 'archive')).toBeLessThan(300)
    expect(await kit.command(`/v1/tickets/${ticket.id}`, 'trash')).toBeLessThan(300)
    await page.goto(screen(kit.workspace))
    await expect(page.getByRole('heading', { name: 'Archive and trash', level: 1 })).toBeVisible()
    const trashTab = page.getByRole('tab', { name: /^Trash \d+\+?$/ })
    const archiveTab = page.getByRole('tab', { name: /^Archived \d+$/ })
    await expect(trashTab).toHaveAttribute('aria-selected', 'true')
    await expect(archiveTab).toBeVisible()
    await findOnScreen(page, kit.tag)
    await expect(row(page, trashedProject.name)).toBeVisible()
    await expect(row(page, ticket.title)).toBeVisible()
    await expect(row(page, archivedProject.name)).toHaveCount(0)

    // Kind filter: only the Ticket is left.
    await page.getByRole('combobox', { name: 'Kind' }).selectOption('TICKET')
    await expect(row(page, trashedProject.name)).toHaveCount(0)
    await expect(row(page, ticket.title)).toBeVisible()
    await page.getByRole('combobox', { name: 'Kind' }).selectOption('all')
    await findOnScreen(page, `${kit.tag} nothing like this`)
    await expect(page.getByRole('heading', { name: 'Nothing found.' })).toBeVisible()
    await page.getByRole('button', { name: 'Clear search and filters' }).click()
    await expect(page.getByRole('searchbox', { name: 'Search by name' })).toBeFocused()
    await findOnScreen(page, kit.tag)

    // The tabs by keyboard: arrows move and select, Home goes back; only the chosen tab is in the Tab order.
    await trashTab.focus()
    await page.keyboard.press('ArrowRight')
    await expect(archiveTab).toHaveAttribute('aria-selected', 'true')
    await expect(archiveTab).toBeFocused()
    await expect(trashTab).toHaveAttribute('tabindex', '-1')
    await expect(row(page, archivedProject.name)).toBeVisible()
    await page.keyboard.press('Home')
    await expect(trashTab).toHaveAttribute('aria-selected', 'true')
    await expect(trashTab).toBeFocused()

    // The row menu by keyboard: Enter opens it on the first item, arrows move, Escape closes it and the focus is back on the button.
    const actions = page.getByRole('button', { name: `Actions for ${trashedProject.name}` })
    await actions.focus()
    await page.keyboard.press('Enter')
    const menu = page.getByRole('menu')
    await expect(menu).toBeVisible()
    await expect(menu.getByRole('menuitem').first()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(menu.getByRole('menuitem').nth(1)).toBeFocused()
    await page.keyboard.press('End')
    await expect(menu.getByRole('menuitem').last()).toBeFocused()
    await page.keyboard.press('Home')
    await expect(menu.getByRole('menuitem').first()).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(actions).toBeFocused()
  })

  test('shows why a permanent deletion is held, before any dialog, in the menu and on the phone sheet', async ({ page, kit }) => {
    const project = await kit.project('archived holder')
    const ticket = await kit.ticket(project.id, 'held ticket')
    expect(await kit.command(`/v1/tickets/${ticket.id}`, 'trash')).toBeLessThan(300)
    expect(await kit.command(`/v1/projects/${project.id}`, 'archive')).toBeLessThan(300)
    await page.goto(screen(kit.workspace))
    await findOnScreen(page, kit.tag)
    const held = row(page, ticket.title)
    await expect(held).toContainText('No automatic deletion')
    await page.getByRole('button', { name: `Actions for ${ticket.key} ${ticket.title}` }).click()
    const purge = page.getByRole('menuitem', { name: /Delete permanently/ })
    await expect(purge).toBeDisabled()
    await expect(purge).toContainText('The Project is archived')
    await page.keyboard.press('Escape')

    // On a phone the same menu is a sheet at the bottom that fits the screen, with the reason under the dimmed item.
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: `Actions for ${ticket.key} ${ticket.title}` }).click()
    const reason = page.getByText('The Project is archived').last()
    await expect(reason).toBeVisible()
    const box = await reason.boundingBox()
    expect(box).not.toBeNull()
    expect((box?.x ?? -1) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(844)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
  })

  test('restores and unarchives Tickets, and deletes one for good after a plain confirmation', async ({ page, kit }) => {
    const project = await kit.project('tickets')
    const trashed = await kit.ticket(project.id, 'comes back')
    const archived = await kit.ticket(project.id, 'unarchived later')
    const gone = await kit.ticket(project.id, 'erased')
    for (const [id, name] of [[trashed.id, 'trash'], [archived.id, 'archive'], [gone.id, 'trash']] as const) {
      expect(await kit.command(`/v1/tickets/${id}`, name)).toBeLessThan(300)
    }
    await page.goto(screen(kit.workspace))
    await findOnScreen(page, kit.tag)
    await expect(row(page, trashed.title)).toBeVisible()

    await page.getByRole('button', { name: `Restore ${trashed.key} ${trashed.title}` }).click()
    await expect(row(page, trashed.title)).toHaveCount(0)
    expect((await callStatus<{ trashedAt?: string | null }>(kit.request, 'GET', `/v1/tickets/${trashed.id}`)).status).toBe(200)

    // Delete for good: one plain confirmation that names the Ticket, then it is gone (a 404).
    await page.getByRole('button', { name: `Actions for ${gone.key} ${gone.title}` }).click()
    await page.getByRole('menuitem', { name: /Delete permanently/ }).click()
    const ask = page.getByRole('dialog', { name: `Delete ${gone.key} for good` })
    await expect(ask).toContainText(`Erases the content and files of Ticket ${gone.key}`)
    await ask.getByRole('button', { name: 'Delete permanently' }).click()
    await expect(row(page, gone.title)).toHaveCount(0)
    await expect.poll(async () => (await callStatus(kit.request, 'GET', `/v1/tickets/${gone.id}`)).status).toBe(404)

    // The archive tab: unarchive puts it back on the boards.
    await page.getByRole('tab', { name: /^Archived/ }).click()
    await expect(row(page, archived.title)).toContainText('Hidden from boards and default search lists')
    await page.getByRole('button', { name: `Unarchive ${archived.key} ${archived.title}` }).click()
    await expect(row(page, archived.title)).toHaveCount(0)
    const read = await callStatus<{ archivedAt?: string | null }>(kit.request, 'GET', `/v1/tickets/${archived.id}`)
    expect(read.body.archivedAt ?? null).toBeNull()
  })

  test('restores a Doc through the Doc module', async ({ page, kit }) => {
    const doc = await kit.doc('restored page')
    expect((await callStatus(kit.request, 'DELETE', `/v1/docs/${doc.id}`)).status).toBe(204)
    await page.goto(screen(kit.workspace))
    await findOnScreen(page, kit.tag)
    await expect(row(page, doc.title)).toContainText('No automatic deletion')
    await page.getByRole('button', { name: `Restore ${doc.title}` }).click()
    await expect(page.getByText('Document restored')).toBeVisible()
    await expect(row(page, doc.title)).toHaveCount(0)
    const back = await callStatus<{ trash?: unknown }>(kit.request, 'GET', `/v1/docs/${doc.id}`)
    expect(back.status).toBe(200)
    expect(back.body.trash ?? null).toBeNull()
  })
})

test.describe('permanent deletion of a Project', () => {
  test('shows what goes, asks for the name and the password, then the Project is gone and the audit says so', async ({ page, kit, allowProblem }) => {
    const project = await kit.project('to erase')
    const ticket = await kit.ticket(project.id, 'goes with it')
    expect(ticket.id).toBeTruthy()
    expect(await kit.command(`/v1/projects/${project.id}`, 'trash')).toBeLessThan(300)
    await page.goto(screen(kit.workspace))
    await findOnScreen(page, project.name)
    await page.getByRole('button', { name: `Actions for ${project.name}` }).click()
    await page.getByRole('menuitem', { name: /Delete permanently/ }).click()

    const dialog = page.getByRole('dialog', { name: `Delete the '${project.name}' Project permanently` })
    await expect(dialog.getByRole('heading', { name: 'What is deleted' })).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'What stays' })).toBeVisible()
    await expect(dialog).toContainText('1 Ticket(s)')
    await expect(dialog).toContainText('cannot be used again')
    await expect(dialog).toContainText('This cannot be undone.')
    const confirm = dialog.getByRole('button', { name: 'Delete permanently' })
    const typed = dialog.getByLabel('Type the name to confirm')
    await expect(confirm).toBeDisabled()
    await typed.fill(`${project.name} x`)
    await expect(confirm).toBeDisabled()
    await typed.fill(project.name)
    await expect(confirm).toBeEnabled()

    // The server asks for a recent sign-in once (as it does some minutes after logging in): the password step opens, and
    // the same request runs after it. The first answer is made up; the password and the deletion are real.
    allowProblem(/403 POST .*\/purge/)
    allowProblem(/Failed to load resource: the server responded with a status of 403/)
    await page.route(/\/v1\/projects\/[^/]+\/purge$/, (route) => route.request().method() === 'POST'
      ? route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'reauth_required', message: 'recent authentication is required', details: { methods: ['password'] } }) })
      : route.fallback(), { times: 1 })
    await confirm.click()
    const again = page.getByRole('dialog', { name: 'Confirm it is you' })
    await again.getByLabel('Password').fill(passwordFor(accountA.email))
    // The button does not stick to the password field.
    const field = (await again.getByLabel('Password').boundingBox())!
    const button = (await again.getByRole('button', { name: 'Confirm' }).boundingBox())!
    expect(button.y - (field.y + field.height)).toBeGreaterThanOrEqual(6)
    await again.getByRole('button', { name: 'Confirm' }).click()
    await expect(again).toHaveCount(0)
    await expect(page.getByText(`Deleted '${project.name}' permanently.`)).toBeVisible()
    await expect(row(page, project.name)).toHaveCount(0)

    // Gone: not readable, not in the lists, not found by search.
    await expect.poll(async () => JSON.stringify((await callStatus(kit.request, 'GET', `/v1/workspaces/${kit.workspace}/space`)).body).includes(project.id)).toBe(false)
    await page.goto(`/w/${kit.workspace}/projects?browse=all&q=${encodeURIComponent(kit.tag)}`)
    await expect(page.getByRole('link', { name: new RegExp(project.name) })).toHaveCount(0)
    await page.goto(`/w/${kit.workspace}/search?q=${encodeURIComponent(ticket.title)}&archived=1`)
    await expect(page.getByRole('heading', { name: 'No results.' })).toBeVisible()
    // The audit keeps the entry (and the screen does not call it an automatic clean-up: a person did it).
    await page.goto(`/w/${kit.workspace}/settings/admin/audit`)
    const entry = page.getByRole('row').filter({ hasText: 'Project deleted permanently' }).first()
    await expect(entry).toBeVisible()
    await expect(entry).not.toContainText('automatic clean-up')
  })

  test('a person who is not both a Workspace admin and a Project admin sees the reason, not the action', async ({ browser, kit, watchPage }) => {
    const project = await kit.project('admin only in the project')
    const person = await kit.api.newPerson(kit.workspace, 'projadmin')
    const { context, page } = await signedInContext(browser, person.email, watchPage)
    try {
      // Read with the page's own session: a second sign-in through its cookie jar would end that session under the page's own reads.
      const me = await (await context.request.get('/v1/me')).json() as { id: string }
      const granted = await callStatus(kit.request, 'PUT', `/v1/projects/${project.id}/grants/${me.id}`, { role: 'ADMIN' })
      expect(granted.status).toBeLessThan(300)
      expect(await kit.command(`/v1/projects/${project.id}`, 'trash')).toBeLessThan(300)
      await page.goto(screen(kit.workspace))
      await expect(page.getByRole('heading', { name: 'Archive and trash', level: 1 })).toBeVisible({ timeout: 15_000 })
      await findOnScreen(page, project.name)
      await expect(row(page, project.name)).toBeVisible()
      await page.getByRole('button', { name: `Actions for ${project.name}` }).click()
      const purge = page.getByRole('menuitem', { name: /Delete permanently/ })
      await expect(purge).toBeDisabled()
      await expect(purge).toContainText('Only a Workspace admin who is also a Project admin')
      // They may still restore it: the reason is about the deletion only.
      await page.keyboard.press('Escape')
      await expect(page.getByRole('button', { name: `Restore ${project.name}` })).toBeEnabled()
    } finally {
      await context.close()
    }
  })
})
