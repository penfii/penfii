import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { PUSH_BROWSER, pushDelivery, pushOwner as owner, shownPushes as shown } from '../support/push'
import { expect, test } from '../support/test'

/**
 * PFI-237: a push that was meant for an earlier person of this browser leaves no notification once someone else has
 * signed in. The push is handed to the real service worker through Chromium's protocol, so no push service is needed;
 * subscribing and unsubscribing need one and are covered by unit tests.
 */
test.use(PUSH_BROWSER)
test.skip(({ browserName }) => browserName !== 'chromium', 'only Chromium can deliver a push to a worker on demand')

test('a push for the person who signed out shows nothing to the next one', async ({ page, context, request, baseURL }) => {
  const [first, second] = [await (await apiAs(request, accountA.email)).me(), await (await apiAs(request, accountB.email)).me()]
  const { push, registered } = await pushDelivery(context, page, baseURL)

  await logIn(page, accountA.email)
  await expect.poll(() => owner(page)).toBe(first.id)
  await page.getByRole('button', { name: accountA.name }).click()
  await page.getByRole('menu', { name: accountA.name }).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login/)
  await expect.poll(() => owner(page)).toBe(null)
  await logIn(page, accountB.email)
  await expect.poll(() => owner(page)).toBe(second.id)
  await expect.poll(registered).toBe(true)

  // Elsewhere than the pushed path, so that the window being looked at does not suppress it.
  await page.goto('about:blank')
  await page.goto('/login')
  await push(first.id, 'for the first person')
  await push(second.id, 'for the second person')
  await expect.poll(() => shown(page)).toContain('for the second person')
  expect(await shown(page)).toEqual(['for the second person'])
})
