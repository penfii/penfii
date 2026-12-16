import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-049: the browser fires a dialog's `close` event as a task of its own, after input that may already have asked the
// question again. Answer and ask again inside one task, so that event always comes after the new question (no timing).
test('Esc right after Keep editing asks again, and the late close event of the last answer does not take the question down', async ({ page }) => {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspace = await api.workspaceId()
  const project = await api.createProject(workspace, `e2e-pfi049-again-${randomUUID().slice(0, 6)}`)
  const original = `Original description ${randomUUID().slice(0, 6)}`
  const ticket = await api.createTicket(project.id, 'Ask Again', original)
  await page.goto(`/w/${workspace}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = page.getByRole('complementary', { name: 'Ticket detail' })

  await panel.getByRole('button', { name: 'Edit description' }).click()
  const editor = panel.getByRole('textbox', { name: 'Description' })
  await editor.fill(`${original} changed`)
  await editor.press('Escape')
  const confirm = page.getByRole('dialog', { name: 'Leave the description?' })
  await expect(confirm).toBeVisible()

  const keep = await confirm.getByRole('button', { name: 'Keep editing' }).elementHandle()
  const field = await editor.elementHandle()
  // Microtasks (React applies an answer in one) run between the steps; tasks, the close event among them, do not.
  const steps = await page.evaluate(async ([button, text]) => {
    const dialog = (button as HTMLElement).closest('dialog') as HTMLDialogElement
    const microtasks = () => new Promise<void>((resolve) => queueMicrotask(resolve))
    ;(button as HTMLElement).click()
    await microtasks()
    const answered = dialog.open
    ;(text as HTMLElement).focus()
    text?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
    await microtasks()
    return { answered, askedAgain: dialog.open }
  }, [keep, field] as const)
  expect(steps).toEqual({ answered: false, askedAgain: true })
  // A later task: the close event of the Keep editing answer has been fired by now.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve)))
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: 'Discard' }).click()
  await expect(editor).toHaveCount(0)
  await expect(panel).toContainText(original)
})
