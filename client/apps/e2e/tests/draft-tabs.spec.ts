import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PR-M1: one conversation open in two tabs of one person. Both tabs go on from the same saved text; whichever the server
 * saw second is refused as stale and retried. Neither tab may lose what it shows without being told, and a text that
 * only goes on from what a tab shows is taken without a word.
 *
 * The order is made, not timed: tab 2 types first but its save is held until tab 1's save has been answered.
 */
test('two tabs that each went on from one draft are told, and each keeps or can get back its text', async ({ page, request, expectProblem, allowProblem }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await api.createChannel(workspaceId, `e2e-draft-tabs-${tag}`)
  await logIn(page, accountA.email)
  const url = `/w/${workspaceId}/c/${channel.conversationId}`
  const tab1 = await page.context().newPage()
  const tab2 = page
  const box = (tab: typeof page) => tab.getByRole('textbox', { name: 'Write a message' })
  const saves = (tab: typeof page) => tab.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/v1/drafts')

  // The stale save of tab 2 is refused with 409 (tab 2 is the watched page).
  expectProblem(/^409 PUT .*\/v1\/drafts/)
  allowProblem(/status of 409/)

  await tab1.goto(url)
  await tab2.goto(url)
  await box(tab1).click()
  await tab1.keyboard.type('base')
  await saves(tab1)
  // Tab 2 takes the saved draft as it is, without a word.
  await expect(box(tab2)).toHaveValue('base')
  await expect(tab2.locator('.draft-notice')).toHaveCount(0)

  // A text that goes on from the shown one is taken without a word.
  await box(tab1).press('End')
  await tab1.keyboard.type(' more')
  await saves(tab1)
  await expect(box(tab2)).toHaveValue('base more')
  await expect(tab2.locator('.draft-notice')).toHaveCount(0)

  // Tab 2 types first; its save is held until tab 1's has been answered.
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await tab2.route((address) => address.pathname === '/v1/drafts', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    await held
    return route.continue()
  })
  await box(tab2).click()
  await tab2.keyboard.press('End')
  await tab2.keyboard.type(' BBB')
  await box(tab1).click()
  await tab1.keyboard.press('End')
  await tab1.keyboard.type(' AAA')
  await saves(tab1)
  // Tab 2 is typing: it keeps its text and offers the other.
  await expect(tab2.locator('.draft-notice')).toContainText('What you are writing here is kept')
  const stale = saves(tab2)
  release()
  await stale

  // Tab 1 was not typing: it shows the newer text, says so, and gives its own back.
  await expect(box(tab1)).toHaveValue('base more BBB')
  await expect(tab1.locator('.draft-notice')).toContainText('replaced by the one saved in another tab')
  await tab1.locator('.draft-notice').getByRole('button', { name: 'Put my text back' }).click()
  await expect(box(tab1)).toHaveValue('base more AAA')
  // Tab 2 keeps what it shows; the second text is one click away.
  await expect(box(tab2)).toHaveValue('base more BBB')
})

// Step 9 (F1): tab 2 typed on after the text that tab 1 then sent. Tab 2 keeps its text, says that its first part was sent
// from another tab, and removes exactly that part when asked. The sent text does not come back into tab 1.
test('a tab whose text begins with what another tab sent says so and removes that part on request', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-draft-sent-${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  const url = `/w/${workspaceId}/c/${channel.conversationId}`
  const tab1 = await page.context().newPage()
  const tab2 = page
  const box = (tab: typeof page) => tab.getByRole('textbox', { name: 'Write a message' })
  const saved = (tab: typeof page) => tab.waitForResponse((response) => response.request().method() === 'PUT' && new URL(response.url()).pathname === '/v1/drafts')

  await tab1.goto(url)
  await tab2.goto(url)
  await box(tab1).click()
  await tab1.keyboard.type('second')
  await saved(tab1)
  await expect(box(tab2)).toHaveValue('second')

  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await tab2.route((address) => address.pathname === '/v1/drafts', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    await held
    return route.continue()
  })
  await box(tab2).click()
  await tab2.keyboard.press('End')
  await tab2.keyboard.type(' more')
  // Tab 1 sends what it shows.
  await box(tab1).click()
  await tab1.keyboard.press('Enter')
  await expect(tab1.getByText('second', { exact: true }).first()).toBeVisible()
  await expect(box(tab1)).toHaveValue('')

  // Tab 2 keeps its text and says its first part was sent.
  await expect(box(tab2)).toHaveValue('second more')
  const note = tab2.locator('.draft-notice')
  await expect(note).toContainText('The first part (“second”) was already sent from another tab.')
  release()
  // The sent text does not come back into tab 1.
  await tab1.waitForTimeout(1_000)
  await expect(box(tab1)).toHaveValue('')
  await note.getByRole('button', { name: 'Remove the sent part' }).click()
  await expect(box(tab2)).toHaveValue(' more')
  await expect(note).toHaveCount(0)
})

