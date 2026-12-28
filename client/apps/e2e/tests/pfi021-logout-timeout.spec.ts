import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn, signedInContext } from '../support/api'

// PFI-021: a sign-out whose answer never reaches the page. The server really ends the session, the answer is held back for
// good, and the page gives up on it after its wait (`LOGOUT_WAIT_MS`, 10 s; the page's clock is moved on, not waited for).
// Then: the person is at the sign-in page, a reload stays there (nothing of the old session is revived), and signing in as
// another account shows only that account: no name, e-mail or id of the first one is on the page or in the browser's storage.

test.describe('PFI-021: a sign-out that times out', () => {
  test('a reload and then another account show nothing of the first account', async ({ browser, request, watchPage, allowProblem }) => {
    // The second account is made for this test: a fixture account may hold the first one's name on its own screens (a DM
    // another spec sent), which says nothing about what this tab kept.
    const api = await apiAs(request, accountA.email)
    const next = await api.newPerson(await api.workspaceId(), 'pfi021')
    // The page's own abandoned request is what this test makes.
    allowProblem(/session\/logout/)
    const { context, page } = await signedInContext(browser, accountA.email, watchPage)
    const before = await (await page.request.get('/v1/me')).json() as { id: string; email: string }
    expect(before.email).toBe(accountA.email)

    let serverDone = () => {}
    const ended = new Promise<void>((resolve) => { serverDone = resolve })
    await page.route('**/v1/session/logout', async (route) => {
      await route.fetch()
      serverDone()
      await new Promise<never>(() => undefined)
    })
    await page.clock.install()
    await page.getByRole('button', { name: accountA.name }).click()
    await page.getByRole('menu', { name: accountA.name }).getByRole('menuitem', { name: 'Sign out' }).click()
    // The server has to be done before anything asks it about the session.
    await ended
    await page.clock.fastForward(10_000)
    await expect(page).toHaveURL(/\/login/)

    // The server ended the session: nothing signed-in is left for a reload to revive.
    await page.unroute('**/v1/session/logout')
    await page.reload()
    await expect(page).toHaveURL(/\/login/)
    expect((await page.request.get('/v1/me')).status()).toBe(401)

    await logIn(page, next.email)
    await expect(page.getByRole('button', { name: next.name })).toBeVisible()
    const body = (await page.locator('body').innerText()).toLowerCase()
    expect(body).not.toContain(accountA.name.toLowerCase())
    expect(body).not.toContain(accountA.email.toLowerCase())
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
    expect(stored).not.toContain(before.id)
    expect(stored.toLowerCase()).not.toContain(accountA.email.toLowerCase())
    const now = await (await page.request.get('/v1/me')).json() as { email: string }
    expect(now.email).toBe(next.email)
    await context.close()
  })
})
