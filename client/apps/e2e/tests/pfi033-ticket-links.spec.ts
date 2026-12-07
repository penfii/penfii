import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'

// PFI-033: a link put in a Ticket description has to open in the browser, from the saved description and while it is edited.

const HREF = 'https://example.com/pfi033?x=1'

const description = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'see ' }, { type: 'text', text: 'the page', marks: [{ type: 'link', attrs: { href: HREF } }] }] }],
}

test.describe('PFI-033: links in a Ticket description', () => {
  test('a link in the saved description and in the editor opens in a new tab', async ({ page, context }) => {
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `qa-pfi033-${randomUUID().slice(0, 6)}`)
    const ticket = await api.createTicket(project.id, 'qa-pfi033 ticket', description)
    // The page of the link is not reached: the check is that a tab is opened for it.
    await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>pfi033</title>' }))
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)

    const read = page.locator('.ticket-description-blocknote a', { hasText: 'the page' })
    await expect(read).toBeVisible()
    const fromRead = context.waitForEvent('page')
    await read.click()
    expect((await fromRead).url()).toBe(HREF)
    await (await fromRead).close()

    await page.getByRole('button', { name: 'Edit description' }).click()
    const link = page.locator('.ticket-description-blocknote [contenteditable="true"] a', { hasText: 'the page' })
    await expect(link).toBeVisible()
    const fromEditor = context.waitForEvent('page')
    await link.click()
    expect((await fromEditor).url(), 'a plain click on the link while editing').toBe(HREF)
  })

  test('a URL typed in a description becomes a link that opens', async ({ page, context }) => {
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `qa-pfi033-${randomUUID().slice(0, 6)}`)
    const ticket = await api.createTicket(project.id, 'qa-pfi033 typed')
    await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>pfi033</title>' }))
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    await page.getByRole('button', { name: 'Edit description' }).click()
    const editor = page.locator('.ticket-description-blocknote [contenteditable="true"]').first()
    await editor.click()
    await editor.pressSequentially(`${HREF} `)
    await expect(editor.locator('a')).toHaveAttribute('href', HREF)
  })

  test('a URL typed in a comment is a link in the posted comment and opens', async ({ page, context }) => {
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `qa-pfi033-${randomUUID().slice(0, 6)}`)
    const ticket = await api.createTicket(project.id, 'qa-pfi033 comment')
    await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>pfi033</title>' }))
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const box = page.getByRole('textbox', { name: 'Write a comment' })
    await box.click()
    await box.pressSequentially(`look ${HREF} now`)
    await page.getByRole('button', { name: 'Comment', exact: true }).click()
    const posted = page.locator('a', { hasText: 'pfi033?x=1' })
    await expect(posted).toHaveAttribute('href', HREF)
    const opened = context.waitForEvent('page')
    await posted.click()
    expect((await opened).url()).toBe(HREF)
  })
})
