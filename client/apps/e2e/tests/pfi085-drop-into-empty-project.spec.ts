import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-085 AC 1 (lead decision M25): empty Projects show as drop targets only during a drag; after the first 20, the
// product's More projects… row opens the normal Move dialog. Fillers put this test's target behind that overflow so the
// test covers the same path regardless of Projects left by other specs.
test('a Doc dragged toward empty Projects can reach the overflow and move into its target', async ({ page }) => {
  // The 20 overflow rows wrap in the narrow Docs sidebar. Keep them and the source in one viewport so WebKit does not
  // lose the native drag when the sidebar scrolls mid-drag.
  await page.setViewportSize({ width: 1366, height: 2400 })
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 8)
  const projectName = `zzz-e2e-pfi085-empty-${tag}`
  const project = await api.createProject(workspaceId, projectName)
  for (let index = 0; index < 20; index += 1) {
    await api.createProject(workspaceId, `aaa-e2e-pfi085-overflow-${tag}-${index.toString().padStart(2, '0')}`)
  }
  const response = await page.request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { title: `e2e-pfi085-doc-${tag}`, visibility: 'WORKSPACE', contentMd: 'A page to move.\n', projectId: null },
  })
  expect(response.status()).toBe(201)
  const { id } = await response.json() as { id: string }

  await page.goto(`/w/${workspaceId}/docs`)
  const tree = page.getByRole('navigation', { name: 'Document list' })
  const source = tree.locator('.doc-tree-row', { hasText: `e2e-pfi085-doc-${tag}` })
  await expect(source).toBeVisible()
  const target = tree.locator(`[data-drop-project="${project.id}"]`)
  const more = tree.locator('[data-drop-project="more"]')
  await expect(target).toHaveCount(0)
  await expect(more).toHaveCount(0)

  // `locator.dragTo` needs the target before the drag starts, and this one appears only once a drag is under way: the
  // mouse does the same steps by hand (press on the row, move, wait for the drop row, move onto it, release).
  await source.scrollIntoViewIfNeeded()
  const from = (await source.boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + 12, { steps: 4 })
  await expect(target).toHaveCount(0)
  await expect(more).toBeVisible()
  await more.scrollIntoViewIfNeeded()
  const to = (await more.boundingBox())!
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 })
  // WebKit dispatches dragenter on the last step into this tall wrapped row; a small move inside it generates dragover.
  await page.mouse.move(to.x + to.width / 2 + 1, to.y + to.height / 2 + 1)
  await expect(more).toHaveClass(/is-drop/)
  await page.mouse.up()

  const move = page.getByRole('dialog', { name: 'Move document' })
  await expect(move).toBeVisible()
  await move.getByLabel('Project').selectOption(project.id)
  const moveButton = move.getByRole('button', { name: 'Move' })
  await expect(moveButton).toBeEnabled()
  await moveButton.click()
  await expect.poll(async () => ((await api.doc(id)) as { projectId?: string | null }).projectId).toBe(project.id)
  await expect(tree.locator('[data-drop-project]')).toHaveCount(0)
  // The Project now holds a Doc, so it has its own group with the page in it.
  await expect(tree.getByRole('button', { name: projectName })).toBeVisible()
})

// A Project heading in the Docs list that first read as the Project's id and then as its name changed its height under a
// pointer that was already pressed on a row, so the drag began on another element and the drop rows never came (found by the
// full run, where the Space answers after the list). The list now waits for the names: it never shows an id.
test('the Docs list waits for the Projects’ names and keeps a row where it is while they arrive', async ({ page }) => {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 8)
  const projectName = `e2e-pfi085-names-${tag}`
  const project = await api.createProject(workspaceId, projectName)
  const response = await page.request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { title: `e2e-pfi085-named-${tag}`, visibility: 'PROJECT', scopeProjectId: project.id, contentMd: 'x\n', projectId: project.id },
  })
  expect(response.status()).toBe(201)

  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/space', async (route) => {
    await gate
    await route.continue()
  })
  const treeAnswered = page.waitForResponse((answer) => answer.url().includes(`/workspaces/${workspaceId}/docs/tree`))
  await page.goto(`/w/${workspaceId}/docs`)
  await treeAnswered
  const tree = page.getByRole('navigation', { name: 'Document list' })
  // The pages are known, the names are not: no heading (and so no id) is shown yet.
  await expect(page.getByRole('complementary', { name: 'Docs' }).locator('[aria-busy="true"]').first()).toBeVisible()
  await expect(tree).toHaveCount(0)
  await expect(page.getByText(project.id)).toHaveCount(0)
  release()
  await expect(tree.getByRole('button', { name: new RegExp(projectName) })).toBeVisible()
  await expect(page.getByText(project.id)).toHaveCount(0)
})
