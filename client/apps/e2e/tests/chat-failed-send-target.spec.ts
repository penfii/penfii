import { randomUUID } from 'node:crypto'
import { request as newRequest } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// A send that failed belongs to the channel it was written in: the screen is reused for the next channel, and it must
// neither offer nor post that message there.
test('a failed message stays with its channel and is sent again there, never to the next one', async ({ page, request, allowProblem }) => {
  allowProblem(/502/) // the send this test makes fail
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const id = randomUUID().slice(0, 6)
  const first = await api.createChannel(workspaceId, `e2e-target-a-${id}`, 'PRIVATE')
  const second = await api.createChannel(workspaceId, `e2e-target-b-${id}`)
  let down = true
  await page.route(`**/v1/conversations/${first.conversationId}/messages`, async (route) => {
    if (!down || route.request().method() !== 'POST') return route.fallback()
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${first.conversationId}`)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.click()
  await box.pressSequentially(`private words ${id}`)
  await box.press('ControlOrMeta+Enter')
  const failed = page.locator('.message.outgoing-failed')
  await expect(failed).toContainText(`private words ${id}`)

  // Inside the app, as a person goes: the channel list. Other specs, and the other engine's run of this one, add channels to
  // this workspace, and the list folds away the ones past its limit.
  const go = async (name: string) => {
    const link = page.getByRole('link', { name })
    const more = page.getByRole('button', { name: /^Show \d+ more channels$/ }).first()
    await expect(link.or(more).first()).toBeVisible()
    if (!(await link.isVisible())) await more.click()
    await link.click()
  }
  await go(`e2e-target-b-${id}`)
  await expect(page.getByRole('heading', { name: `# e2e-target-b-${id}` })).toBeVisible()
  await expect(failed).toHaveCount(0)
  await expect(box).toHaveValue('')

  down = false
  await go(`e2e-target-a-${id}`)
  await failed.getByRole('button').click()
  await expect(failed).toHaveCount(0)
  // Sent, not only on its way: the row of a send that is running is a `.message` too.
  await expect(page.locator('.message.outgoing-sending')).toHaveCount(0)
  await expect(page.locator('.message').filter({ hasText: `private words ${id}` })).toHaveCount(1)

  const stored = async (conversationId: string) =>
    (await request.get(`/v1/conversations/${conversationId}/messages`, { headers: { 'x-penfii-client': '1' } })).text()
  expect(await stored(first.conversationId)).toContain(`private words ${id}`)
  expect(await stored(second.conversationId)).not.toContain(`private words ${id}`)
})

// The server has the message but its answer is cut. A changed message is a new one: it is not refused, and nor is any
// after it; the same message sent again is still one message.
test('after a lost answer a changed message is sent, and an unchanged retry is not doubled', async ({ page, request, allowProblem }) => {
  allowProblem(/502/) // the answers this test cuts
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-lost-${randomUUID().slice(0, 6)}`, 'PRIVATE')
  let lose = false
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (!lose || route.request().method() !== 'POST') return route.fallback()
    lose = false
    await route.fetch() // the server stores it
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  const failed = page.locator('.message.outgoing-failed')
  const send = async (text: string) => {
    await box.fill(text)
    await box.press('ControlOrMeta+Enter')
  }
  const stored = async () => {
    const response = await request.get(`/v1/conversations/${channel.conversationId}/messages`, { headers: { 'x-penfii-client': '1' } })
    return JSON.stringify(await response.json())
  }
  const copies = async (text: string) => (await stored()).split(`"bodyMd":"${text}"`).length - 1

  lose = true
  await send('kept once')
  await expect(failed).toBeVisible()
  await failed.getByRole('button').click()
  await expect(failed).toHaveCount(0)
  expect(await copies('kept once')).toBe(1)

  lose = true
  await send('first words')
  await expect(failed).toBeVisible()
  await send('changed words')
  await expect(failed).toHaveCount(0)
  // Not only no longer failed but sent: while it is on its way the box takes no next send.
  await expect(box).toHaveValue('')
  await expect(page.locator('.message.outgoing-sending')).toHaveCount(0)
  await send('and one more')
  await expect(page.locator('.message').filter({ hasText: 'and one more' })).toHaveCount(1)
  for (const text of ['first words', 'changed words', 'and one more']) expect(await copies(text)).toBe(1)
})

// The page of a DM that has not started is reused when the person picks someone else.
test('what was typed for one new direct message is not sent to the next person', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  // People of this run's own: with a direct message already there, the page of a new one opens that conversation instead.
  const person = async (label: string) => (await (await apiAs(await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL }), (await api.newPerson(workspaceId, label)).email)).me())
  const first = await person('target-first')
  const second = await person('target-second')
  await logIn(page, accountA.email)
  const open = (userId: string) => page.evaluate((to) => {
    // As the app's own link does it: the page stays, only the address changes.
    history.pushState({ idx: ((history.state as { idx?: number } | null)?.idx ?? 0) + 1 }, '', to)
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  }, `/w/${workspaceId}/dm/new?users=${userId}`)
  await page.goto(`/w/${workspaceId}/dm/new?users=${first.id}`)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill(`for the first only ${randomUUID().slice(0, 6)}`)
  const typed = await box.inputValue()
  await open(second.id)
  await expect(page).toHaveURL(new RegExp(second.id))
  await expect(box).toHaveValue('')
  await box.fill('for the second')
  await box.press('ControlOrMeta+Enter')
  await expect(page).toHaveURL(/\/c\//)
  const conversationId = page.url().split('/c/')[1]!.split(/[/?]/)[0]
  const stored = await (await request.get(`/v1/conversations/${conversationId}/messages`, { headers: { 'x-penfii-client': '1' } })).text()
  expect(stored).toContain('for the second')
  expect(stored).not.toContain(typed)
})

// Leaving the page of a new direct message while it is being sent must not delete the file that is on its way.
test('a new direct message with a file arrives although the recipient is changed while it is sent', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  // People of this run's own: with a direct message already there, the page of a new one opens that conversation instead.
  const person = async (label: string) => (await (await apiAs(await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL }), (await api.newPerson(workspaceId, label)).email)).me())
  const first = await person('target-first')
  const second = await person('target-second')
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(`**/v1/workspaces/${workspaceId}/dms`, async (route) => {
    if (route.request().method() === 'POST') await held
    await route.fallback()
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/dm/new?users=${first.id}`)
  const words = `with a file ${randomUUID().slice(0, 6)}`
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from(words) })
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill(words)
  const sendButton = page.locator('.composer-send')
  await expect(sendButton).toBeEnabled()
  const sending = page.waitForRequest((sent) => sent.url().endsWith('/dms') && sent.method() === 'POST')
  await sendButton.click()
  await sending
  await page.evaluate((to) => {
    history.pushState({ idx: ((history.state as { idx?: number } | null)?.idx ?? 0) + 1 }, '', to)
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  }, `/w/${workspaceId}/dm/new?users=${first.id},${second.id}`) // a group: no conversation with these yet
  await expect(box).toHaveValue('')
  const delivered = page.waitForResponse((answer) => /\/conversations\/[^/]+\/messages$/.test(answer.url()) && answer.request().method() === 'POST')
  release()
  const answer = await delivered
  expect(answer.status()).toBe(201)
  const stored = await (await request.get(answer.url(), { headers: { 'x-penfii-client': '1' } })).text()
  expect(stored).toContain(words)
  expect(stored).toContain('note.txt')
  await expect(page).toHaveURL(new RegExp(`dm/new.*${second.id}`))
})

// The answer of a send with a file is lost, but the message arrives: nothing of it stays to be sent again.
test('a message with a file that turns up after a lost answer takes its failed row and file with it', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-arrived-${randomUUID().slice(0, 6)}`, 'PRIVATE')
  let lose = true
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (!lose || route.request().method() !== 'POST') return route.fallback()
    lose = false
    await route.fetch() // the server stores it
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'arrived.txt', mimeType: 'text/plain', buffer: Buffer.from('arrived') })
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill('it got there')
  await expect(page.locator('.composer-send')).toBeEnabled()
  await box.press('ControlOrMeta+Enter')
  await expect(page.locator('.message:not(.outgoing-failed)').filter({ hasText: 'it got there' })).toContainText('arrived.txt')
  await expect(page.locator('.message.outgoing-failed')).toHaveCount(0)
  await expect(page.locator('.composer')).not.toContainText('arrived.txt')
  await expect(box).toHaveValue('')
  await box.fill('something new')
  await box.press('ControlOrMeta+Enter')
  await expect(page.locator('.message:not(.outgoing-failed)').filter({ hasText: 'something new' })).toHaveCount(1)
  await expect(page.locator('.message.outgoing-failed')).toHaveCount(0)
})

// The other order: the message is on screen while the send still waits, and the answer fails only after that.
test('a message that shows before its send is given up on leaves no failed row behind', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, `e2e-late-${randomUUID().slice(0, 6)}`, 'PRIVATE')
  let cut = () => {}
  const shown = new Promise<void>((resolve) => { cut = resolve })
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    await route.fetch() // the server stores it
    await shown
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  await page.locator('.composer input[type=file]').setInputFiles({ name: 'early.txt', mimeType: 'text/plain', buffer: Buffer.from('early') })
  const box = page.getByRole('textbox', { name: /message/i }).last()
  await box.fill('seen before the answer')
  await expect(page.locator('.composer-send')).toBeEnabled()
  const answered = page.waitForResponse((answer) => answer.url().endsWith('/messages') && answer.request().method() === 'POST')
  await box.press('ControlOrMeta+Enter')
  await expect(page.locator('.message:not(.outgoing-sending):not(.outgoing-failed)').filter({ hasText: 'seen before the answer' }).filter({ hasText: 'early.txt' })).toHaveCount(1)
  cut()
  await answered
  await expect(box).toHaveValue('')
  await expect(page.locator('.message.outgoing-failed')).toHaveCount(0)
  await expect(page.locator('.composer')).not.toContainText('early.txt')
})
