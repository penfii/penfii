import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/*
 * PFI-274: a mention in a Doc comment leads to that comment, from the Inbox and from the address a push carries,
 * even when the comment is past the first page of the list.
 */
test('a mention in a Doc comment opens the page at that comment, and Back returns to the Inbox row', async ({ page, request, playwright, baseURL }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const reader = await owner.newPerson(workspaceId, 'mentioned', 'ADMIN')
  const asReader = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true })
  const signedIn = await asReader.post('/v1/session/login', { headers: { 'x-penfii-client': '1' }, data: { email: reader.email, password: passwordFor(reader.email) } })
  expect(signedIn.ok()).toBe(true)
  const readerId = ((await (await asReader.get('/v1/me')).json()) as { id: string }).id

  const doc = await owner.createDoc(workspaceId, `e2e-arrival ${randomUUID().slice(0, 6)}`)
  const post = async (bodyMd: string) => {
    const response = await request.post(`/v1/docs/${doc.id}/comments`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd } })
    expect(response.ok(), await response.text()).toBe(true)
    return ((await response.json()) as { id: string }).id
  }
  // More than one page of comments, so the mention is not in the first one that is read.
  for (let at = 0; at < 105; at += 1) await post(`filler ${String(at)}`)
  const commentId = await post(`[@mentioned](penfii:user/${readerId}) please look`)

  await logIn(page, reader.email)
  await page.goto(`/w/${workspaceId}/inbox`)
  const row = page.getByRole('link', { name: /e2e-arrival/ }).or(page.getByRole('button', { name: /e2e-arrival/ })).first()
  const comment = page.locator(`[data-comment-id="${commentId}"]`)
  await row.click()
  await expect(comment).toBeFocused()
  await expect(comment).toBeInViewport()
  await expect(page).toHaveURL(new RegExp(`/docs\\?doc=${doc.id}$`))
  await page.goBack()
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/inbox$`))
  await expect(row).toBeFocused()

  // The address a push carries (core/src/push.rs, checked against server/api/inbox-addresses.json).
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}&comment=${commentId}`)
  await expect(comment).toBeFocused()
  await expect(comment).toBeInViewport()
  await asReader.dispose()
})
