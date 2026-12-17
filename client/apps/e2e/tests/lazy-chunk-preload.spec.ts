import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/**
 * A lazy import used to bring a stylesheet of its own and ran only after the sheet was in, with a modulepreload link already added for
 * each of its scripts; a sheet that was late under load left the links unused until the browser warned "preloaded using link preload but
 * not used within a few seconds from the window's load event" (it named MarkdownView, useQueries, ime and recentModel on different runs).
 * The build now puts every sheet in the page's own stylesheet (\`cssCodeSplit: false\` in apps/web/vite.config.ts), so no import waits for
 * one. The Renderer is a lazy chunk (its import runs when a Sprint's goal is first drawn): it asks for no stylesheet, and the page has one.
 */
test('a lazy chunk brings no stylesheet of its own: no import waits for a sheet', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `e2e-preload ${randomUUID().slice(0, 6)}`)
  await owner.createSprint(project.id, 'Sprint preload', '2026-12-14', '2026-12-25')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
  await expect(page.getByRole('button', { name: 'Edit goal', exact: true }).first()).toBeVisible()
  const sheetsAtLoad = await page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].map((link) => link.getAttribute('href')))
  expect(sheetsAtLoad, 'the page links one stylesheet').toHaveLength(1)

  // Anything the page asks for from here on that is a stylesheet fails the test.
  const asked: string[] = []
  await page.route('**/*.css', async (route) => {
    asked.push(route.request().url())
    await route.continue()
  })
  await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
  await page.locator('.short-markdown-field textarea.md-textarea').fill('Ship the beta')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  // The goal is drawn by the Renderer, a chunk of its own, and the editor that was opened is another.
  await expect(page.getByText('Ship the beta')).toBeVisible()
  expect(asked, 'stylesheets asked for by lazy imports').toEqual([])
  const sheetsNow = await page.evaluate(() => [...document.querySelectorAll('link[rel="stylesheet"]')].map((link) => link.getAttribute('href')))
  expect(sheetsNow, 'no stylesheet was added by a lazy import').toEqual(sheetsAtLoad)
})
