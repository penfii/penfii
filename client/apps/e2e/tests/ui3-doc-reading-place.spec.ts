import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-3-S-3: somebody else saves a long page while it is being read: the words being read stay where they are on the screen.
const paragraphs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `## Part ${String(from + i)}\n\nWords of part ${String(from + i)} on a long page.\n\nMore words of part ${String(from + i)}.`).join('\n\n')

test('a save by somebody else does not move the reader', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-reading-place-${randomUUID().slice(0, 6)}`
  const headers = { 'x-penfii-client': '1' }
  const made = await request.post(`/v1/workspaces/${workspaceId}/docs`, { headers: { ...headers, 'idempotency-key': randomUUID() }, data: { title, visibility: 'WORKSPACE', contentMd: paragraphs(1, 60) } })
  expect(made.ok()).toBe(true)
  const doc = (await made.json()) as { id: string; revisionNo: number }
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  const read = page.getByText('Words of part 30 on a long page.', { exact: true })
  await read.evaluate((element) => { element.scrollIntoView({ block: 'center' }) })
  const top = async () => Math.round((await read.boundingBox())?.y ?? -1)
  let revision = doc.revisionNo
  for (const added of ['added above once', 'added above twice']) {
    const before = await top()
    const contentMd = paragraphs(1, 60).replace('## Part 3\n', `${added}\n\nand a second paragraph\n\n## Part 3\n`)
    const saved = await request.put(`/v1/docs/${doc.id}/content`, { headers: { ...headers, 'idempotency-key': randomUUID() }, data: { expectedRevisionNo: revision, title, contentMd } })
    expect(saved.ok()).toBe(true)
    revision = ((await saved.json()) as { revisionNo: number }).revisionNo
    await expect(page.getByText(added, { exact: true })).toBeAttached()
    await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThanOrEqual(2)
  }
})
