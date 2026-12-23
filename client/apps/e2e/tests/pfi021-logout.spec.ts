import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { signedInContext } from '../support/api'

// PFI-021: from the moment a person asks to sign out, the signed-in screens send no read of their own. The server ends the
// session while the answer to the sign-out is still on its way; a read started in that time is answered 401 for a session
// this tab is ending itself. The order is controlled here: the sign-out is really done on the server and its answer is held.
// A read that was already on its way when Sign out was pressed (the signed-in page was still loading its own, the `space` list in
// WebKit) is not a read of the sign-out: it is aborted by the sign-out. So the page's own `fetch` is logged in the page, in the order
// the page calls it, together with the click on Sign out; only calls after that click count. (Playwright's `request` event is
// delivered late and cannot tell which side of the click a request began on.)

test.describe('PFI-021: signing out', () => {
  test('no read leaves the page between the server ending the session and the page hearing of it', async ({ browser, watchPage }) => {
    const { context, page } = await signedInContext(browser, accountA.email, watchPage)
    let serverDone = () => {}
    const ended = new Promise<void>((resolve) => { serverDone = resolve })
    let answer = () => {}
    const answerHeld = new Promise<void>((resolve) => { answer = resolve })
    await page.route('**/v1/session/logout', async (route) => {
      const real = await route.fetch()
      serverDone()
      await answerHeld
      await route.fulfill({ response: real })
    })
    await page.getByRole('button', { name: accountA.name }).click()
    await page.evaluate(() => {
      const log: string[] = []
      ;(window as unknown as { __calls: string[] }).__calls = log
      const original = window.fetch.bind(window)
      window.fetch = (input, init) => {
        log.push(`${init?.method ?? 'GET'} ${new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.href, location.href).pathname}`)
        return original(input, init)
      }
      document.addEventListener('click', () => log.push('click'), true)
    })
    await page.getByRole('menu', { name: accountA.name }).getByRole('menuitem', { name: 'Sign out' }).click()
    await ended
    // The things that make the screens read again: the tab coming back and getting focus. Only what is old is read then
    // (PFI-201), so the app's clock is first moved past the longest fresh time.
    await page.clock.setFixedTime(Date.now() + 6 * 60_000)
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
      window.dispatchEvent(new Event('focus'))
    })
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const calls = await page.evaluate(() => (window as unknown as { __calls: string[] }).__calls)
    const afterClick = calls.slice(calls.lastIndexOf('click') + 1).filter((call) => call.split(' ')[1].startsWith('/v1/') && call !== 'POST /v1/session/logout')
    expect(afterClick, `the page's own calls: ${calls.join(', ')}`).toEqual([])
    answer()
    await expect(page).toHaveURL(/\/login/)
    await context.close()
  })
})
