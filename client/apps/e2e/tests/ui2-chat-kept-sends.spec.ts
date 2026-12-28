import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-2-O-5: a failed send is the person's typed text. It is there again after a reload and after a session that ended by
// itself, once, and sending it again posts one message.
test('a failed send survives the end of the session and is sent once', async ({ page, request, allowProblem }) => {
  allowProblem(/502|401/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await api.createChannel(workspaceId, `e2e-kept-${tag}`, 'PRIVATE')
  let down = true
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (!down || route.request().method() !== 'POST') return route.fallback()
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  const url = `/w/${workspaceId}/c/${channel.conversationId}`
  await logIn(page, accountA.email)
  await page.goto(url)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  const failed = page.locator('.message.outgoing-failed')
  const sent = page.locator('.message:not(.outgoing-failed):not(.outgoing-sending)').filter({ hasText: `keep me ${tag}` })
  await box.fill(`keep me ${tag}`)
  await box.press('ControlOrMeta+Enter')
  await expect(failed).toBeVisible()
  // The Draft is stored before the session goes.
  await expect.poll(async () => JSON.stringify(await (await apiAs(request, accountA.email)).draft('CHANNEL_COMPOSE', channel.conversationId))).toContain(`keep me ${tag}`)

  await page.context().clearCookies()
  await page.reload()
  await expect(page).toHaveURL(/\/login/)
  await logIn(page, accountA.email)
  await page.goto(url)
  await expect(failed).toContainText(`keep me ${tag}`)
  await expect(box).toHaveValue(`keep me ${tag}`)
  await expect(sent).toHaveCount(0)

  down = false
  await failed.getByRole('button').click()
  await expect(failed).toHaveCount(0)
  await expect(sent).toHaveCount(1)
  await page.reload()
  await expect(sent).toHaveCount(1)
  await expect(failed).toHaveCount(0)
  await expect(box).toHaveValue('')
})

// G1: after a reload the files are cards of the box again, so what is sent from the box takes them.
test('the files of a brought-back send are in the box again and go with what is sent', async ({ page, request, allowProblem }) => {
  allowProblem(/502/)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const channel = await api.createChannel(workspaceId, `e2e-kept-file-${tag}`, 'PRIVATE')
  let down = true
  await page.route(`**/v1/conversations/${channel.conversationId}/messages`, async (route) => {
    if (!down || route.request().method() !== 'POST') return route.fallback()
    await route.fulfill({ status: 502, contentType: 'application/json', body: '{"code":"bad_gateway","message":"bad gateway"}' })
  })
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const box = page.getByRole('textbox', { name: /message/i }).last()
  const failed = page.locator('.message.outgoing-failed')
  const composer = page.locator('.composer').last()
  await composer.locator('input[type=file]').setInputFiles({ name: `kept-${tag}.txt`, mimeType: 'text/plain', buffer: Buffer.from('kept') })
  await expect(composer).toContainText(`kept-${tag}.txt`)
  await box.fill(`with a file ${tag}`)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  await box.press('ControlOrMeta+Enter')
  await expect(failed).toBeVisible()

  down = false
  await page.reload()
  await expect(failed).toContainText(`with a file ${tag}`)
  await expect(composer).toContainText(`kept-${tag}.txt`)
  await expect(box).toHaveValue(`with a file ${tag}`)
  await box.fill(`edited ${tag}`)
  await box.press('ControlOrMeta+Enter')
  const sent = page.locator('.message:not(.outgoing-failed):not(.outgoing-sending)').filter({ hasText: `edited ${tag}` })
  await expect(sent).toContainText(`kept-${tag}.txt`)
  await expect(failed).toHaveCount(0)
  await expect(composer).not.toContainText(`kept-${tag}.txt`)
})
