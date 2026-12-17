import { randomUUID } from 'node:crypto'
import type { CDPSession, Locator, Page } from '@playwright/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-127: a chosen mention is followed by a space the editor writes for the person; when the next thing typed is the honorific
// 님 or 께, that space goes, so the honorific sits on the mention (@이름님). The text is composed by an input method here: the
// DevTools protocol shows the jamo being composed (`Input.imeSetComposition`) and commits the syllable (`Input.insertText`),
// as a Korean IME does. While it is composing, the space stays (a composing ㄴ or 니 is not yet 님). Only Chromium speaks this
// protocol: Firefox and WebKit cannot be driven this way.
test.skip(({ browserName }) => browserName !== 'chromium', 'Input.imeSetComposition is a Chromium DevTools command')

async function setup(page: Page, request: Parameters<typeof apiAs>[0]) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-ime-mention-${randomUUID().slice(0, 6)}`)
  // A mention offers the people of the conversation: the second account is made a member of it. The request context holds one
  // session, so the second account's id is read first and the first account signs in again to add it.
  const bravoId = (await (await apiAs(request, accountB.email)).me()).id
  await (await apiAs(request, accountA.email)).addChannelMember(channel.id, bravoId)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const box: Locator = page.getByRole('textbox', { name: 'Write a message' }).first()
  await box.click()
  // `@` and the start of the name (a mention's query ends at a space); the person is picked from the menu.
  await box.pressSequentially('@E2E')
  const option = page.getByRole('option', { name: new RegExp(accountB.name) }).first()
  await expect(option).toBeVisible()
  await option.click()
  // The mention is in, followed by the space the editor wrote.
  await expect(box).toHaveValue(new RegExp(`^\\[@${accountB.name}\\]\\(penfii:user/[0-9a-f-]{36}\\) $`))
  const mention = (await box.inputValue()).trimEnd()
  const cdp: CDPSession = await page.context().newCDPSession(page)
  return { box, mention, cdp }
}

test('님 composed after a chosen mention takes the space away; while it is composing the space is still there', async ({ page, request }) => {
  const { box, mention, cdp } = await setup(page, request)
  // ㄴ -> 니 -> 님, each a state of the composition; the text is not final until it is committed.
  for (const state of ['ㄴ', '니', '님']) {
    await cdp.send('Input.imeSetComposition', { text: state, selectionStart: 1, selectionEnd: 1 })
    await expect(box).toHaveValue(`${mention} ${state}`)
  }
  await cdp.send('Input.insertText', { text: '님' })
  await expect(box).toHaveValue(`${mention}님`)
  // The caret is after the honorific: what is typed next follows it.
  await cdp.send('Input.insertText', { text: '께서' })
  await expect(box).toHaveValue(`${mention}님께서`)
})

test('께 committed after a chosen mention takes the space away too', async ({ page, request }) => {
  const { box, mention, cdp } = await setup(page, request)
  await cdp.send('Input.imeSetComposition', { text: 'ㄲ', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.imeSetComposition', { text: '께', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '께' })
  await expect(box).toHaveValue(`${mention}께`)
})

test('another word committed after a chosen mention keeps the space, and a 님 later in the sentence keeps its own', async ({ page, request }) => {
  const { box, mention, cdp } = await setup(page, request)
  await cdp.send('Input.imeSetComposition', { text: '확', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '확인' })
  await expect(box).toHaveValue(`${mention} 확인`)
  await cdp.send('Input.imeSetComposition', { text: '님', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '님' })
  await expect(box).toHaveValue(`${mention} 확인님`)
})

test('the message that is sent carries the mention and the honorific without the space', async ({ page, request }) => {
  const { box, cdp } = await setup(page, request)
  await cdp.send('Input.imeSetComposition', { text: '님', selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '님' })
  await cdp.send('Input.insertText', { text: ' 확인 부탁드립니다.' })
  const sent = page.waitForResponse((answer) => answer.request().method() === 'POST' && /\/v1\/conversations\/[^/]+\/messages$/.test(new URL(answer.url()).pathname))
  await box.press('Enter')
  const body = JSON.parse((await sent).request().postData() ?? '{}') as { bodyMd: string }
  expect(body.bodyMd).toMatch(/^\[@\]\(penfii:user\/[0-9a-f-]{36}\)님 확인 부탁드립니다\.$/)
  await expect(page.locator('.message .mention').last()).toHaveText(`@${accountB.name}`)
  await expect(page.locator('.message').last()).toContainText(`@${accountB.name}님 확인 부탁드립니다.`)
})
