import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-147, PFI-155: the rail and the sidebar keep their widths in px at 200 % text and wrap inside; a folded sidebar section stays
// folded after a reload; "Restore defaults" opens it again.

test('at 200 % text the rail and the sidebar keep their width and their text stays inside', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/inbox`)
  const widths = () => page.evaluate(() => ({
    rail: document.querySelector('.rail')?.getBoundingClientRect().width ?? 0,
    nav: document.querySelector('.workspace-nav')?.getBoundingClientRect().width ?? 0,
  }))
  await expect(page.locator('.rail')).toBeVisible()
  const before = await widths()
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  const after = await widths()
  // Widths are in px: larger text does not widen the rail or the sidebar.
  expect(Math.abs(after.rail - before.rail)).toBeLessThanOrEqual(1)
  expect(Math.abs(after.nav - before.nav)).toBeLessThanOrEqual(1)
  const overflowing = await page.evaluate(() => {
    const rail = document.querySelector('.rail')?.getBoundingClientRect()
    const nav = document.querySelector('.workspace-nav')?.getBoundingClientRect()
    const bad: string[] = []
    for (const [root, box] of [['.rail', rail], ['.workspace-nav', nav]] as const) {
      if (!box) { bad.push(`${root} missing`); continue }
      for (const element of document.querySelectorAll(`${root} a, ${root} button, ${root} h3`)) {
        const rect = element.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) continue
        if (rect.right > box.right + 1 || rect.left < box.left - 1) bad.push(`${root} ${(element.textContent ?? '').trim().slice(0, 24)} sticks out`)
        if (element.scrollWidth > element.clientWidth + 1 && getComputedStyle(element).textOverflow !== 'ellipsis') bad.push(`${root} ${(element.textContent ?? '').trim().slice(0, 24)} is cut`)
      }
    }
    return bad
  })
  expect(overflowing).toEqual([])
})

test('a folded sidebar section stays folded after a reload, and Restore defaults opens it again', async ({ page, request }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspace}/inbox`)
  await page.getByRole('link', { name: 'Chat', exact: true }).click()
  const channels = page.locator('.workspace-nav .side-section-toggle').filter({ hasText: 'Channels' }).first()
  await expect(channels).toHaveAttribute('aria-expanded', 'true')
  await channels.click()
  await expect(channels).toHaveAttribute('aria-expanded', 'false')
  await page.reload()
  await expect(page.locator('.workspace-nav .side-section-toggle').filter({ hasText: 'Channels' }).first()).toHaveAttribute('aria-expanded', 'false')

  await page.goto(`/w/${workspace}/settings/appearance`)
  await page.getByRole('button', { name: 'Restore defaults' }).click()
  await expect(page.getByText('The layout was restored to its defaults')).toBeVisible()
  await page.goto(`/w/${workspace}/inbox`)
  await page.getByRole('link', { name: 'Chat', exact: true }).click()
  await expect(page.locator('.workspace-nav .side-section-toggle').filter({ hasText: 'Channels' }).first()).toHaveAttribute('aria-expanded', 'true')
})
