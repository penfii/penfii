import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * WCAG 2.5.8: a target is at least 24 x 24 CSS px where the pointer is coarse (a phone, a tablet), without changing a desktop's
 * density. Measured on an emulated phone (Chromium and WebKit can emulate a coarse pointer; Firefox cannot). A link inside a
 * line of text is exempt, as is a checkbox whose label is at least that big.
 */
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

async function small(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out = new Map<string, number>()
    const seen = (element: Element) => {
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.height > 0 && getComputedStyle(element).visibility === 'visible' && !element.closest('[hidden], [aria-hidden="true"], [inert], .visually-hidden, .skip-link')
    }
    const targets = document.querySelectorAll<HTMLElement>('button, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], a[href], input:not([type="hidden"]), select, textarea, summary')
    for (const element of targets) {
      if (!seen(element) || (element as HTMLButtonElement).disabled) continue
      let box = element.getBoundingClientRect()
      if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio') && element.labels?.[0]) box = element.labels[0].getBoundingClientRect()
      if (element instanceof HTMLAnchorElement && getComputedStyle(element).display === 'inline' && (element.parentElement?.textContent ?? '').trim().length > (element.textContent ?? '').trim().length + 2) continue
      if (box.width >= 23.5 && box.height >= 23.5) continue
      const name = `${element.tagName.toLowerCase()}.${(element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2).join('.')} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 20)}" ${Math.round(box.width)}x${Math.round(box.height)}`
      out.set(name, (out.get(name) ?? 0) + 1)
    }
    return [...out].map(([name, count]) => `${name} (${count}x)`)
  })
}

test('interactive controls are at least 24 px on a coarse pointer', async ({ page, request, browserName }) => {
  test.skip(browserName === 'firefox', 'Firefox cannot emulate a coarse pointer')
  test.setTimeout(180_000)
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-touch ${randomUUID().slice(0, 6)}`)
  const epic = await api.createTicket(project.id, 'An epic')
  for (const title of ['One', 'Two', 'Three']) await api.createTicket(project.id, `${title} task`)
  await api.createDoc(workspaceId, `e2e-touch doc ${randomUUID().slice(0, 6)}`)
  await logIn(page, accountA.email)
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the emulation is a coarse pointer').toBe(true)
  const work = `/w/${workspaceId}/projects/${project.id}/work`
  const found: string[] = []
  for (const [name, url] of [
    ['home', `/w/${workspaceId}`], ['docs home', `/w/${workspaceId}/docs`], ['board', `${work}?layout=board`], ['list', `${work}?layout=list`],
    ['table', `${work}?layout=table`], ['ticket panel', `${work}?layout=board&panel=ticket:${epic.id}`], ['projects', `/w/${workspaceId}/projects`],
    ['overview', `/w/${workspaceId}/projects/${project.id}`], ['chat', `/w/${workspaceId}/chat`], ['settings', `/w/${workspaceId}/settings`],
  ] as const) {
    await page.goto(url)
    await expect(page.getByRole('heading').first()).toBeVisible()
    await page.waitForTimeout(700)
    for (const item of await small(page)) found.push(`${name}: ${item}`)
  }
  expect(found, 'controls under 24 x 24 px').toEqual([])
})
