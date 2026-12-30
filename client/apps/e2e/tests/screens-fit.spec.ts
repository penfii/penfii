import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

/*
 * PFI-323, from the last round of real use: what was cut, covered or out of line at some width or text size.
 * Everything is made for the test (`e2e-fit-*`).
 */
const HEADERS = { 'x-penfii-client': '1' }
const qaName = (kind: string) => `e2e-fit-${kind}-${randomUUID().slice(0, 8)}`

async function open(page: Page) {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  return { api, workspaceId, base: `/w/${workspaceId}` }
}

test('on a phone every tool of the Ticket views is whole on screen and as high as a finger needs, in both languages and with very large text', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { api, workspaceId, base } = await open(page)
  const project = await api.createProject(workspaceId, qaName('tools'))
  await api.createTicket(project.id, qaName('ticket'))
  const views = [`${base}/projects/${project.id}/work?layout=board`, `${base}/projects/${project.id}/work?layout=table`, `${base}/my-work`]
  for (const locale of ['ko-KR', 'en-US']) {
    for (const size of ['default', 'xlarge']) {
      await page.evaluate(([language, ui]) => {
        localStorage.setItem('penfii.locale', language!)
        localStorage.setItem('penfii.display.ui', ui!)
      }, [locale, size])
      for (const url of views) {
        await page.goto(url)
        for (const width of [320, 360, 390, 414]) {
          await page.setViewportSize({ width, height: 844 })
          await test.step(`${url.slice(base.length)} ${locale} ${size} ${String(width)}`, async () => {
            await expect(page.locator('.view-controls .pop-trigger')).toHaveCount(3)
            expect(await page.evaluate(() => (document.documentElement.dataset.uiSize ?? 'default'))).toBe(size)
            const off = await page.evaluate(() => {
              const controls = [...document.querySelectorAll('.view-controls :is(input, button), .view-layouts button, .view-bar-fixed button, .board-toolbar :is(button, small)')]
              return controls.filter((element) => element.getClientRects().length > 0 && !element.closest('.pop-panel')).flatMap((element) => {
                const box = element.getBoundingClientRect()
                const name = element.getAttribute('aria-label') ?? element.textContent
                return [
                  box.left < 0 || box.right > window.innerWidth + 0.5 ? `${name} is cut: ${box.left}-${box.right}` : '',
                  element.closest('.view-controls') && box.height < 43.99 ? `${name} is ${box.height} high` : '',
                ].filter(Boolean)
              })
            })
            expect(off).toEqual([])
            expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
          })
        }
      }
    }
  }
})

test('a long name in a table cell wraps, and a list item that starts with one keeps its mark at the first line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { api, workspaceId, base } = await open(page)
  const project = await api.createProject(workspaceId, qaName('names'))
  const ticket = await api.createTicket(project.id, 'a name of many words that goes on '.repeat(8).trim())
  const chip = `[ticket](penfii:ticket/${ticket.id})`
  const answer = await page.request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { ...HEADERS, 'idempotency-key': randomUUID() },
    data: { title: qaName('doc'), visibility: 'WORKSPACE', contentMd: `| a | b |\n| --- | --- |\n| ${chip} | x |\n\n- ${chip}\n- ${chip}\n` },
  })
  expect(answer.status(), await answer.text()).toBe(201)
  const { id } = await answer.json() as { id: string }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto(`${base}/docs?doc=${id}`)
    await expect(page.locator('.md-body a.link-chip[data-ref-state="ok"]')).toHaveCount(3)
    const seen = await page.evaluate(() => {
      const [first, second] = [...document.querySelectorAll('.md-body li .link-chip')].map((element) => element.getBoundingClientRect())
      const item = document.querySelector('.md-body li')!
      // The mark of an item stands on the baseline of its first line, where an empty piece of text put before the name stands too.
      const mark = document.createElement('span')
      item.prepend(mark)
      const line = mark.getBoundingClientRect()
      mark.remove()
      return { cell: document.querySelector('.md-body td .link-chip')!.getBoundingClientRect().width, lines: first!.height / line.height, off: Math.abs(line.top - first!.top), gap: second!.top - first!.bottom }
    })
    expect(seen.cell).toBeLessThanOrEqual(24 * 16)
    expect(seen.lines, 'the name takes several lines').toBeGreaterThan(1.8)
    expect(seen.off, 'the mark is level with the first line').toBeLessThanOrEqual(6)
    expect(seen.gap, 'two names do not touch').toBeGreaterThanOrEqual(1)
  }
})

test('a posted comment taller than the panel starts below the section tabs, and a wheel turn stops the scroll to it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { api, workspaceId, base } = await open(page)
  const project = await api.createProject(workspaceId, qaName('comments'))
  const ticket = await api.createTicket(project.id, qaName('ticket'))
  const tall = (name: string) => [name, ...Array.from({ length: 60 }, (_, at) => `line ${String(at)}`)].join('\n\n')
  for (const name of ['one', 'two']) {
    const sent = await page.request.post(`/v1/tickets/${ticket.id}/comments`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { bodyMd: tall(name) } })
    expect(sent.ok(), await sent.text()).toBe(true)
  }
  await page.goto(`${base}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const rows = page.locator('[data-comment-id]')
  await expect(rows).toHaveCount(2)
  const box = page.getByRole('textbox', { name: 'Write a comment' })
  await box.fill(tall('three'))
  await box.press('Control+Enter')
  await expect(rows).toHaveCount(3)
  const under = () => page.evaluate(() => {
    const row = [...document.querySelectorAll('[data-comment-id]')].at(-1)!
    return row.getBoundingClientRect().top - row.closest('.ticket-section')!.querySelector(':scope > .tabs')!.getBoundingClientRect().bottom
  })
  await expect.poll(async () => Math.abs(await under())).toBeLessThanOrEqual(2)

  // The scroll is stopped by the act itself: the place it is told to keep is where it was at that moment.
  await page.evaluate(() => {
    const seen: ScrollToOptions[] = []
    Object.assign(window, { seen })
    const scrollTo = Element.prototype.scrollTo
    Element.prototype.scrollTo = function (this: Element, ...to: unknown[]) {
      if (typeof to[0] === 'object') seen.push(to[0] as ScrollToOptions)
      return (scrollTo as (...given: unknown[]) => void).apply(this, to)
    } as typeof scrollTo
  })
  await box.fill(tall('four'))
  await box.press('Control+Enter')
  await expect(rows).toHaveCount(4)
  await page.evaluate(() => window.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 })))
  expect(await page.evaluate(() => (window as unknown as { seen: ScrollToOptions[] }).seen.filter((to) => to.behavior === 'instant').length)).toBe(1)
})

test('the tab line of Recent visits is as wide as the page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { base } = await open(page)
  await page.goto(`${base}/recent`)
  const tabs = page.locator('.recent-page > .tabs')
  await expect(tabs).toBeVisible()
  // Measured against what holds the page, not the page itself: the line ends as far from the right edge as it starts from the left.
  const [before, after] = await tabs.evaluate((element) => {
    const line = element.getBoundingClientRect()
    const around = element.parentElement!.parentElement!
    const left = around.getBoundingClientRect().left + around.clientLeft
    return [line.left - left, left + around.clientWidth - line.right]
  })
  expect(Math.abs(after! - before!)).toBeLessThanOrEqual(1)
})
