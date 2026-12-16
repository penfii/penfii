import { randomUUID } from 'node:crypto'
import type { CDPSession, Locator, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-099: Korean typed through an input method in the shared Markdown editor, in a real Chromium. The composition is driven
// with the DevTools protocol as an IME drives it: `Input.imeSetComposition` shows the syllable being composed (the page gets
// compositionstart/update and input events with `isComposing`), a key pressed meanwhile reaches the page as a composing
// keydown, and `Input.insertText` commits the syllable (compositionend). Only Chromium speaks this protocol: Firefox and
// WebKit cannot be driven this way, and no engine's real OS input method can be driven from a test.
test.skip(({ browserName }) => browserName !== 'chromium', 'Input.imeSetComposition is a Chromium DevTools command')

const HEADERS = { 'x-penfii-client': '1' }

type Ime = {
  /** Shows `text` as the syllables being composed, as a Korean IME does while a person types. */
  compose: (text: string) => Promise<void>
  /** Enter pressed while composing: the IME's own key (keyCode 229, as Chromium on Windows and Linux reports it). */
  enterWhileComposing: () => Promise<void>
  /** Ends the composition with `text`, as the IME commits it. */
  commit: (text: string) => Promise<void>
  /** The keydown events for Enter the page saw: whether each was composing. */
  enters: () => Promise<Array<{ isComposing: boolean; keyCode: number }>>
}

async function ime(page: Page): Promise<Ime> {
  const cdp: CDPSession = await page.context().newCDPSession(page)
  await page.evaluate(() => {
    const seen: Array<{ isComposing: boolean; keyCode: number }> = []
    ;(window as unknown as { __enters: typeof seen }).__enters = seen
    document.addEventListener('keydown', (event) => { if (event.key === 'Enter' || event.keyCode === 229) seen.push({ isComposing: event.isComposing, keyCode: event.keyCode }) }, true)
  })
  return {
    compose: async (text) => {
      // One call per growing prefix, as the composing text grows key by key.
      for (let end = 1; end <= text.length; end += 1) {
        await cdp.send('Input.imeSetComposition', { text: text.slice(0, end), selectionStart: end, selectionEnd: end })
      }
    },
    enterWhileComposing: async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    },
    commit: async (text) => { await cdp.send('Input.insertText', { text }) },
    enters: () => page.evaluate(() => (window as unknown as { __enters: Array<{ isComposing: boolean; keyCode: number }> }).__enters),
  }
}

/** Lets the page handle what it was sent (the key events are already delivered; this waits one paint). */
const settle = (page: Page) => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))

async function expectComposingEnterSeen(input: Ime) {
  const enters = await input.enters()
  expect(enters.length).toBeGreaterThan(0)
  expect(enters.at(-1)).toEqual({ isComposing: true, keyCode: 229 })
}

test.describe('PFI-099: Korean input method in the shared editor (Chromium)', () => {
  test('chat: Enter while composing does not send; Enter after the commit sends exactly the text', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const channel = await api.createChannel(workspaceId, `e2e-ime-ko-${Date.now()}`)
    const word = `안녕하세요 ${randomUUID().slice(0, 6)}`
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const box = page.getByRole('textbox', { name: /message/i }).first()
    await box.click()
    const input = await ime(page)

    await input.compose('안녕하세요')
    await input.enterWhileComposing()
    await settle(page)
    await expectComposingEnterSeen(input)
    await expect(box).toHaveValue('안녕하세요')
    await input.commit('안녕하세요')
    await expect(box).toHaveValue('안녕하세요')
    await page.keyboard.type(word.slice('안녕하세요'.length))
    await settle(page)
    expect(JSON.stringify(await api.messages(channel.conversationId))).not.toContain('안녕하세요')

    await box.press('Enter')
    await expect(page.getByRole('article').getByText(word, { exact: true })).toBeVisible()
    await expect(box).toHaveValue('')
    // The row above can be the optimistic one: wait for the stored message, which must be the text and nothing else.
    const stored = async () => ((await api.messages(channel.conversationId)) as unknown as Array<{ bodyMd: string | null }>).map((item) => item.bodyMd).filter((body) => body?.includes('안녕하세요'))
    await expect.poll(stored).toEqual([word])
  })

  test('ticket comment: the / menu takes no choice on a composing Enter, and takes one on a plain Enter', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e IME ${randomUUID().slice(0, 5)}`)
    const ticket = await api.createTicket(project.id, 'IME comment')
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const panel = page.getByRole('complementary', { name: 'Ticket detail' })
    const box = panel.getByRole('textbox', { name: 'Write a comment' })
    // A ticket opens on its heading (M66): move into the box as a person does.
    await box.click()
    await expect(box).toBeFocused()
    const input = await ime(page)

    await page.keyboard.type('/')
    await input.compose('인용')
    const menu = panel.getByRole('listbox')
    await expect(menu.getByRole('option').first()).toBeVisible()
    await input.enterWhileComposing()
    await settle(page)
    await expectComposingEnterSeen(input)
    await input.commit('인용')
    await expect(box).toHaveValue('/인용')
    // The comment was not posted either.
    expect(JSON.stringify(await (await request.get(`/v1/tickets/${ticket.id}/comments`, { headers: HEADERS })).json())).not.toContain('인용')

    // After the commit the same menu takes Enter: the slash word becomes a quote.
    await expect(menu.getByRole('option').first()).toBeVisible()
    await box.press('Enter')
    await expect(box).toHaveValue('> ')
  })

  test('ticket comment: the @ menu does not insert a reference on a composing Enter', async ({ page, request }) => {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const project = await api.createProject(workspaceId, `e2e IME ${randomUUID().slice(0, 5)}`)
    const tag = randomUUID().slice(0, 4)
    // A Hangul word of this run (PFI-121): the @ list shows 3 Tickets, and a fixed word matched the Tickets of earlier runs
    // on the same stack too, so this run's could fall out of the list.
    const word = `한글참조${[...tag].map((digit) => '가나다라마바사아자차카타파하거너'[Number.parseInt(digit, 16)]).join('')}`
    await api.createTicket(project.id, `${word} ${tag}`)
    const ticket = await api.createTicket(project.id, 'IME mention')
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
    const panel = page.getByRole('complementary', { name: 'Ticket detail' })
    const box = panel.getByRole('textbox', { name: 'Write a comment' })
    // A ticket opens on its heading (M66): move into the box as a person does.
    await box.click()
    await expect(box).toBeFocused()
    const input = await ime(page)

    await page.keyboard.type('@')
    await input.compose(word)
    const option = panel.getByRole('listbox').getByRole('option', { name: new RegExp(`${word} ${tag}`) })
    await expect(option).toBeVisible()
    await input.enterWhileComposing()
    await settle(page)
    await expectComposingEnterSeen(input)
    await input.commit(word)
    await expect(box).toHaveValue(`@${word}`)
  })

  async function editDoc(page: Page, request: Parameters<typeof apiAs>[0]): Promise<{ editor: Locator; input: Ime }> {
    const api = await apiAs(request, accountA.email)
    const workspaceId = await api.workspaceId()
    const doc = await api.createDoc(workspaceId, `e2e IME doc ${Date.now()}`)
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('[data-doc-editor] textarea.md-textarea')
    await editor.click()
    return { editor, input: await ime(page) }
  }

  test('Doc page: the / menu takes no choice on a composing Enter', async ({ page, request }) => {
    const { editor, input } = await editDoc(page, request)
    await page.keyboard.type('/')
    await input.compose('제목')
    await expect(page.getByRole('listbox').getByRole('option').first()).toBeVisible()
    await input.enterWhileComposing()
    await settle(page)
    await expectComposingEnterSeen(input)
    await input.commit('제목')
    await expect(editor).toHaveValue('/제목')
  })

  test('Doc page: a list item is not continued by a composing Enter, and is by a plain one', async ({ page, request }) => {
    const { editor, input } = await editDoc(page, request)
    await page.keyboard.type('- ')
    await input.compose('항목')
    await input.enterWhileComposing()
    await settle(page)
    await expectComposingEnterSeen(input)
    await input.commit('항목')
    await expect(editor).toHaveValue('- 항목')
    await editor.press('Enter')
    await expect(editor).toHaveValue('- 항목\n- ')
  })
})
