import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'

// PFI-025: data of the same workspace that arrives or is fetched again while a person types `@` must not end the typing or
// close the list. The order is controlled by holding an answer of the app's own space request, not by waiting.

const isSpace = (url: string) => /\/v1\/workspaces\/[^/]+\/space(\?|$)/.test(new URL(url).pathname + new URL(url).search)

test.describe('PFI-025: the @ list while the workspace data loads', () => {
  test('typing finished before the space arrives still gets its list, with people and Tickets', async ({ page }) => {
    // One sign-in (the page's); the API calls of the setup use its cookie.
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const word = `zq${randomUUID().slice(0, 6)}`
    const project = await api.createProject(workspaceId, `QA mention ${word}`)
    await api.createTicket(project.id, `Fix the ${word} login`)
    const channel = await api.createChannel(workspaceId, `qa-mention-${word}`)

    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let heldCount = 0
    await page.route((url) => isSpace(url.href), async (route) => {
      heldCount += 1
      await held
      await route.fallback()
    })
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const box = page.getByRole('textbox', { name: /message/i }).last()
    await box.click()
    await box.pressSequentially(`see @${word}`)
    await expect(box).toContainText(`@${word}`)
    expect(heldCount).toBeGreaterThan(0)
    release()
    const tickets = page.getByRole('group', { name: 'Tickets' })
    await expect(tickets).toContainText(`Fix the ${word} login`)
    // The people part is asked again once the conversation is known (the people of the workspace are listed after the channel's).
    await box.pressSequentially(' @e2e')
    await expect(page.getByRole('option', { name: /E2E Bravo/ })).toBeVisible()
  })

  test('the space of the same workspace fetched again with changes keeps the list open and the typing going', async ({ page }) => {
    // One sign-in (the page's); the API calls of the setup use its cookie.
    await logIn(page, accountA.email)
    const api = new Api(page.request)
    const workspaceId = await api.workspaceId()
    const word = `zq${randomUUID().slice(0, 6)}`
    const project = await api.createProject(workspaceId, `QA mention again ${word}`)
    await api.createTicket(project.id, `Fix the ${word} login`)
    const channel = await api.createChannel(workspaceId, `qa-mention-again-${word}`)

    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const box = page.getByRole('textbox', { name: /message/i }).last()
    await box.click()
    await box.pressSequentially(`see @${word.slice(0, -1)}`)
    const tickets = page.getByRole('group', { name: 'Tickets' })
    await expect(tickets).toContainText(`Fix the ${word} login`)

    // A change of the workspace's data (another channel) makes the space come again with a different content.
    await api.createChannel(workspaceId, `qa-mention-new-${word}`)
    const again = page.waitForResponse((response) => isSpace(response.url()) && response.ok())
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
    await again
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await expect(tickets).toContainText(`Fix the ${word} login`)
    // Typing on still searches: the word is not in the state of a closed list.
    await box.pressSequentially(word.slice(-1))
    await expect(tickets).toContainText(`Fix the ${word} login`)
    await box.press('Enter')
    await expect(page.locator('.message')).toHaveCount(0)
    await expect(box.locator('a, [data-editor-reference-id]')).toHaveCount(1)
  })
})
