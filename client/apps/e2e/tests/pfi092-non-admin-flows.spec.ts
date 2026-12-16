import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

const headers = { 'x-penfii-client': '1' }

test('a workspace member can save and revert personal settings, edit a Doc, and a viewer has no save path', async ({ page, request }) => {
  const admin = await apiAs(request, accountA.email)
  const workspace = await admin.workspaceId()
  const memberEmail = process.env.E2E_EMAIL_MEMBER ?? 'mu-member@example.test'
  const memberId = (await (await apiAs(request, memberEmail)).me()).id
  await apiAs(request, accountA.email)

  const title = `e2e-pfi092-${randomUUID().slice(0, 6)}`
  const doc = await admin.createDoc(workspace, title)
  const content = 'Original Doc content.'
  const saved = await request.put(`/v1/docs/${doc.id}/content`, {
    headers,
    data: { expectedRevisionNo: doc.revisionNo, title, contentMd: content },
  })
  expect(saved.ok()).toBe(true)
  const participant = await request.put(`/v1/docs/${doc.id}/participants`, {
    headers,
    data: { participants: [{ userId: memberId, role: 'EDITOR' }] },
  })
  expect(participant.ok()).toBe(true)

  await logIn(page, memberEmail)
  const meResponse = await page.request.get('/v1/me', { headers })
  expect(meResponse.ok()).toBe(true)
  const me = await meResponse.json() as { displayName: string; jobTitle: string | null }

  await page.goto(`/w/${workspace}/settings`)
  const jobTitle = page.getByLabel('Title (optional)')
  const temporaryTitle = `QA ${randomUUID().slice(0, 6)}`
  await jobTitle.fill(temporaryTitle)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('.profile-savebar[data-state="saved"]')).toBeVisible()
  await expect.poll(async () => (await page.request.get('/v1/me', { headers }).then((response) => response.json()) as { jobTitle: string | null }).jobTitle).toBe(temporaryTitle)

  const name = page.getByRole('textbox', { name: /^Display name/ })
  await name.fill(`${me.displayName} unsaved`)
  await page.getByRole('button', { name: 'Revert' }).click()
  await expect(name).toHaveValue(me.displayName)
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)

  // Restore the seeded test member's profile after proving a member can save the field.
  await jobTitle.fill(me.jobTitle ?? '')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('.profile-savebar[data-state="saved"]')).toBeVisible()

  await page.goto(`/w/${workspace}/settings/account`)
  await expect(page.getByLabel('Email')).toHaveAttribute('readonly', '')
  await page.goto(`/w/${workspace}/settings`)
  await page.goto(`/w/${workspace}/docs?doc=${doc.id}`)
  const editor = page.locator('[data-doc-editor] textarea.md-textarea')
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(editor).toHaveValue(content)
  const discarded = 'This Doc draft must be discarded.'
  await editor.fill(discarded)
  await page.getByRole('button', { name: 'Finish editing' }).click()
  const leave = page.getByRole('dialog', { name: 'Finish editing?' })
  await expect(leave).toBeVisible()
  await leave.getByRole('button', { name: 'Keep editing' }).click()
  await expect(editor).toHaveValue(discarded)
  await page.getByRole('button', { name: 'Finish editing' }).click()
  await page.getByRole('dialog', { name: 'Finish editing?' }).getByRole('button', { name: 'Discard and leave' }).click()
  await expect(editor).toHaveCount(0)
  await expect(page.locator('.doc-content')).toContainText(content)
  expect((await admin.doc(doc.id)).contentMd).toBe(content)

  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const updated = `${content}\n\nSaved by an editor.`
  await editor.fill(updated)
  await editor.press('ControlOrMeta+Enter')
  await expect(page.locator('.doc-content')).toContainText('Saved by an editor.')
  expect((await admin.doc(doc.id)).contentMd).toBe(updated)

  const viewer = await request.put(`/v1/docs/${doc.id}/participants`, {
    headers,
    data: { participants: [{ userId: memberId, role: 'VIEWER' }] },
  })
  expect(viewer.ok()).toBe(true)
  await page.reload()
  await expect(page.locator('.doc-content')).toContainText('Saved by an editor.')
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0)
})
