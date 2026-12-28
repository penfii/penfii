import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// UI-1-O-4: on a slow link a click on the rail changed nothing until the next screen had been downloaded.
test('while a screen is downloading the rail marks it and a bar says so', async ({ page, request }) => {
  const workspaceId = await (await apiAs(request, accountA.email)).workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}`)
  const rail = page.getByRole('navigation', { name: 'Workspace' })
  await expect(rail.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page')
  await page.waitForLoadState('networkidle')

  // Every file asked for from now on waits until the test lets it go.
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/assets/**', async (route) => { await held; await route.continue() })
  await rail.getByRole('link', { name: 'Teams' }).click()

  await expect(rail.getByRole('link', { name: 'Teams' })).toHaveAttribute('aria-current', 'page')
  await expect(rail.getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current', 'page')
  await expect(page.locator('.screen-loading')).toBeVisible()
  release()
  await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/directory`))
  await expect(page.locator('.screen-loading')).toHaveCount(0)
})
