import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-299 item 4: on a phone and a tablet the move-to-top, move and favorite buttons and the selection box of a board card are
// 44px at every text size and density, 4px apart, and none of them lies on the card's title. A Project of its own.

/** What is wrong with the cards on screen, in words; an empty list when nothing is. */
const faults = (page: Page) => page.locator('.ticket-card').evaluateAll((cards) => cards.flatMap((card) => {
  const box = (element: Element) => element.getBoundingClientRect()
  const targets = [...card.querySelectorAll('.card-tools > button, .card-pick-target')]
  const texts = [...card.querySelectorAll('.ticket-card-title, .ticket-key')]
  const hit = (a: DOMRect, b: DOMRect) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
  const found: string[] = []
  for (const target of targets) {
    const size = box(target)
    if (size.width < 44 || size.height < 44) found.push(`${target.className}: ${String(size.width)}x${String(size.height)}`)
    for (const text of texts) if (hit(size, box(text))) found.push(`${target.className} lies on ${text.className}: card ${String(Math.round(box(card).width))}, text ${String(Math.round(box(text).left - box(card).left))}..${String(Math.round(box(text).right - box(card).left))} at ${String(Math.round(box(text).top - box(card).top))}, target from ${String(Math.round(size.left - box(card).left))} to y ${String(Math.round(size.bottom - box(card).top))}`)
    for (const other of targets) if (other !== target && hit(size, box(other))) found.push(`${target.className} lies on ${other.className}`)
  }
  const tools = [...card.querySelectorAll('.card-tools > button')].map(box)
  for (let index = 1; index < tools.length; index += 1) if (Math.round(tools[index]!.left - tools[index - 1]!.right) !== 4) found.push('gap is not 4px')
  return found
}))

test('the buttons of a board card are 44px and clear of the title at every text size and density', async ({ browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspace = await owner.workspaceId()
  const project = await owner.createProject(workspace, `e2e-card-${randomUUID().slice(0, 6)}`)
  await owner.createTicket(project.id, '아주 긴 제목의 티켓입니다 온보딩 개편에서 오류 처리 방식을 보완하고 문구를 다듬습니다 first')
  // Finished, so that its card has a selection box, and under another one, so that it has a move-to-top button.
  const above = await owner.createTicket(project.id, 'Finished first')
  const short = await owner.createTicket(project.id, 'A short one')
  const done = (await owner.board(project.id)).columns.find((column) => column.name === 'Done')!
  await owner.moveTicket(above.id, done.id, above.revisionNo)
  await owner.moveTicket(short.id, done.id, short.revisionNo)
  for (const [width, height] of [[390, 844], [1024, 768]] as const) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true })
    const page = await context.newPage()
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspace}/projects/${project.id}/work`)
    await expect(page.locator('.ticket-card').first()).toBeVisible()
    for (const ui of ['small', 'default', 'xlarge']) {
      for (const density of ['compact', 'default', 'comfortable']) {
        await page.evaluate(([size, rows]) => {
          for (const [key, value] of [['penfii.display.ui', size], ['penfii.display.density', rows]] as const) {
            localStorage.setItem(key!, value!)
          }
        }, [ui, density])
        await page.reload()
        await expect(page.locator('.ticket-card').first()).toBeVisible()
        // Every one of them is there to be measured: move-to-top and favorite, on a phone the move button too, and the box.
        const card = page.locator('.ticket-card', { hasText: 'A short one' })
        await card.scrollIntoViewIfNeeded()
        await expect(card.locator('.card-tools > button')).toHaveCount(width === 390 ? 3 : 2)
        await expect(card.locator('.card-pick-target')).toHaveCount(1)
        expect(await faults(page), `${String(width)}px ${ui} ${density}`).toEqual([])
        const root = process.env.E2E_ARTIFACTS_DIR
        if (root && density !== 'comfortable') await page.screenshot({ path: join(root, 'pfi299', `board-${String(width)}-${ui}-${density}.png`) })
      }
    }
    await context.close()
  }
})
