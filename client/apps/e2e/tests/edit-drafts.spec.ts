import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// C-5 (M63): an edit that was open when the page was reloaded is not lost. It is offered ("You have an edit that was not saved"),
// continued with its text, and saved against the revision it started from. In a message edit Enter breaks the line and
// Ctrl+Enter saves, as in every other edit (PFI-102).
test.describe('an unsaved edit survives a reload', () => {
  test('Ticket description and channel message', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `QA edit drafts ${Date.now()}`)
    const ticket = await api.createTicket(project.id, 'Edit draft', 'Original description')
    const channel = await api.createChannel(workspaceId, `edit-drafts-${Date.now()}`)
    await logIn(page, accountA.email)

    // Ticket description.
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const panel = page.getByRole('complementary', { name: 'Ticket detail' })
    await panel.getByRole('button', { name: 'Edit description' }).click()
    await panel.getByRole('textbox', { name: 'Description' }).fill('Half written description')
    await page.reload()
    await expect(panel.getByText('You have an edit that was not saved')).toBeVisible()
    await expect(panel.getByRole('textbox', { name: 'Description' })).toHaveCount(0)
    await panel.getByRole('button', { name: 'Continue editing' }).click()
    const description = panel.getByRole('textbox', { name: 'Description' })
    await expect(description).toHaveValue('Half written description')
    await description.press('Control+Enter')
    await expect(description).toHaveCount(0)
    await expect.poll(async () => (await api.ticket(ticket.id)).descriptionMd).toBe('Half written description')
    await expect(panel.getByText('You have an edit that was not saved')).toHaveCount(0)

    // Channel message: Enter breaks the line, Ctrl+Enter saves.
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const composer = page.locator('.composer').getByRole('textbox').first()
    await composer.fill('first words')
    await composer.press('Enter')
    const message = page.locator('.message', { hasText: 'first words' })
    await expect(message).toBeVisible()
    await message.hover()
    await message.getByRole('button', { name: 'Message actions' }).click()
    await page.getByRole('menuitem', { name: 'Edit' }).click()
    const edit = page.getByRole('textbox', { name: 'Your edit' })
    await edit.fill('first words, half edited')
    await edit.press('Enter')
    await expect(edit).toHaveValue('first words, half edited\n')
    await page.reload()
    const again = page.locator('.message', { hasText: 'first words' })
    await expect(again.getByText('You have an edit that was not saved')).toBeVisible()
    await again.getByRole('button', { name: 'Continue editing' }).click()
    const resumed = page.getByRole('textbox', { name: 'Your edit' })
    await expect(resumed).toHaveValue('first words, half edited\n')
    await resumed.fill('first words, edited and saved')
    await resumed.press('Control+Enter')
    await expect(resumed).toHaveCount(0)
    await expect(page.locator('.message', { hasText: 'first words, edited and saved' })).toBeVisible()
    await expect(page.getByText('You have an edit that was not saved')).toHaveCount(0)
  })
})
