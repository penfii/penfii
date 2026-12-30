import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import axe from 'axe-core'
import { accountA, accountB } from '../support/accounts'
import { Api, apiAs, call, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-347/348: the history of a Doc. What changed comes first, one Back closes the window, restoring shows the change
// first and starts from the revision shown, and a past text leaves the screen when the right to read it is taken away.
const HEADERS = { 'x-penfii-client': '1' }
const FIRST = '## 1. 상황 파악\n\n알림을 받은 사람은 10분 안에 상황 채널을 열고 담당자를 지정합니다.\n\n## 2. 연락 순서\n\n| 순서 | 담당 |\n| --- | --- |\n| 1 | 박민호 |\n\n연락이 닿지 않으면 30분 뒤에 다시 전화합니다.\n'
const SECOND = '## 1. 상황 파악\n\n알림을 받은 사람은 5분 안에 상황 채널을 열고 담당자를 두 명 지정합니다.\n\n고객 영향이 있으면 상태 페이지에 첫 안내를 올립니다.\n\n## 2. 연락 순서\n\n| 순서 | 담당 |\n| --- | --- |\n| 1 | 김지영 |\n'

type Doc = { id: string; revisionNo: number }

/** Text contrast inside the history window, by axe: what is under 4.5:1. */
async function lowContrast(page: Page) {
  // Evaluated, not injected as a tag: the app allows no inline script.
  await page.evaluate(axe.source)
  return page.evaluate(async () => {
    const run = (window as unknown as { axe: { run: (c: string, o: object) => Promise<{ violations: Array<{ nodes: Array<{ html: string }> }> }> } }).axe.run
    return (await run('dialog[open]', { runOnly: ['color-contrast'] })).violations.flatMap((found) => found.nodes.map((node) => node.html.slice(0, 120)))
  })
}

async function twoVersions(request: Parameters<typeof call>[0], workspaceId: string, fields: Record<string, unknown>) {
  const doc = await call<Doc>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { ...fields, contentMd: FIRST })
  await call(request, 'POST', `/v1/docs/${doc.id}/versions`, { expectedRevisionNo: doc.revisionNo })
  const saved = await call<Doc>(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: doc.revisionNo, title: fields.title, contentMd: SECOND })
  return saved
}

test('the history shows the change first, on a desktop and a phone, closes with one Back and restores from what was looked at', async ({ page, browser, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-history-${randomUUID().slice(0, 8)} 결제 장애 대응 절차`
  const doc = await twoVersions(request, workspaceId, { title, visibility: 'WORKSPACE' })
  const root = process.env.E2E_ARTIFACTS_DIR
  const shot = async (on: typeof page, name: string) => { if (root) await on.screenshot({ path: join(root, 'pfi348', `${name}.png`) }) }
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    await page.getByRole('button', { name: 'History' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('button', { name: /^Saved page/ })).toHaveAttribute('aria-current', 'true')
    await expect(dialog.getByLabel('Compare with')).toHaveValue('1')
    await expect(dialog.locator('.hview-text ins').first()).toBeVisible()
    await expect(dialog.locator('.hview-text del').first()).toBeVisible()
    await shot(page, 'desktop-changes-light')
    await dialog.getByRole('button', { name: 'Source' }).click()
    await shot(page, 'desktop-source-light')
    await dialog.getByRole('button', { name: 'Formatted' }).click()
    await dialog.getByRole('button', { name: /^Version 1/ }).click()
    await shot(page, 'desktop-first-light')
    await dialog.getByRole('button', { name: 'Restore this version…' }).click()
    await expect(dialog).toContainText('Restoring version 1 changes this')
    await shot(page, 'desktop-restore-light')
    // One Back closes the window, whatever was chosen inside it.
    await page.goBack()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.doc-content')).toContainText('김지영')
    await page.evaluate(() => localStorage.setItem('penfii.theme', 'dark'))
    await page.reload()
    await page.getByRole('button', { name: 'History' }).click()
    await expect(dialog.locator('.hview-text ins').first()).toBeVisible()
    await shot(page, 'desktop-changes-dark')

    const phone = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const small = await phone.newPage()
    watchPage(small)
    await logIn(small, accountA.email)
    for (const theme of ['light', 'dark']) {
      await small.evaluate((value) => localStorage.setItem('penfii.theme', value), theme)
      // A link to the history opens it at the list.
      await small.goto(`/w/${workspaceId}/docs?doc=${doc.id}&history=current`)
      const narrow = small.getByRole('dialog')
      await expect(narrow.getByRole('button', { name: /^Version 1/ })).toBeVisible()
      await shot(small, `phone-list-${theme}`)
      await narrow.getByRole('button', { name: /^Saved page/ }).click()
      await expect(narrow.locator('.hview-text ins').first()).toBeVisible()
      await shot(small, `phone-changes-${theme}`)
      expect(await small.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    }
    await phone.close()

    // Another person saves while the change to a restore is looked at: it is compared again and asked for anew.
    await page.getByRole('dialog').getByRole('button', { name: /^Version 1/ }).click()
    await dialog.getByRole('button', { name: 'Restore this version…' }).click()
    const other = await call<Doc>(request, 'PUT', `/v1/docs/${doc.id}/content`, { expectedRevisionNo: doc.revisionNo, title, contentMd: `${SECOND}\n늦게 저장한 줄.\n` })
    await expect(dialog).toContainText('The page was saved in the meantime.')
    await expect(dialog.locator('.hview-text')).toContainText('늦게 저장한 줄.')
    const restored = page.waitForRequest((sent) => sent.method() === 'POST' && sent.url().endsWith(`/v1/docs/${doc.id}/versions/1/restore`))
    await dialog.getByRole('button', { name: 'Restore version 1' }).click()
    expect((await restored).postDataJSON()).toEqual({ expectedRevisionNo: other.revisionNo })
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.doc-content')).toContainText('박민호')
  } finally {
    await request.fetch(`/v1/docs/${doc.id}`, { method: 'DELETE', headers: HEADERS })
  }
})

test('closing the window while a restore is under way stays on the page when the answer comes', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-history-close-${randomUUID().slice(0, 8)}`
  const doc = await twoVersions(request, workspaceId, { title, visibility: 'WORKSPACE' })
  try {
    await logIn(page, accountA.email)
    // Two steps behind the window, so that a step too many would be seen.
    await page.goto(`/w/${workspaceId}/docs`)
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    await page.getByRole('button', { name: 'History' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: /^Version 1/ }).click()
    await dialog.getByRole('button', { name: 'Restore this version…' }).click()
    // The answer waits until the window is closed.
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    await page.route(`**/v1/docs/${doc.id}/versions/1/restore`, async (route) => {
      // Asked for unpacked: Firefox accepts zstd, which `route.fetch` does not unpack, so the page could not read the answer handed on.
      const answer = await route.fetch({ headers: { ...route.request().headers(), 'accept-encoding': 'identity' } })
      await held
      await route.fulfill({ response: answer })
    })
    const asked = page.waitForRequest((sent) => sent.url().endsWith('/versions/1/restore'))
    await dialog.getByRole('button', { name: 'Restore version 1' }).click()
    await asked
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    release()
    await expect(page.getByText(/Restored Version 1\./)).toBeVisible()
    expect(new URL(page.url()).searchParams.get('doc')).toBe(doc.id)
    await expect(page.locator('.doc-content')).toContainText('박민호')
  } finally {
    await request.fetch(`/v1/docs/${doc.id}`, { method: 'DELETE', headers: HEADERS })
  }
})

test('an open past text leaves the screen when the right to read the page is taken away', async ({ page, request, expectProblem }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const title = `e2e-history-access-${randomUUID().slice(0, 8)}`
  await logIn(page, accountB.email)
  let docId = ''
  try {
    const reader = (await new Api(page.request).me()).id
    docId = (await twoVersions(request, workspaceId, { title, visibility: 'RESTRICTED', participants: [{ userId: reader, role: 'VIEWER' }] })).id
    await page.goto(`/w/${workspaceId}/docs?doc=${docId}&history=1`)
    await expect(page.getByRole('dialog').locator('.hview-text')).toContainText('10분')
    // The read after the loss is answered 404.
    expectProblem(/404/)
    await call(request, 'PUT', `/v1/docs/${docId}/participants`, { participants: [{ userId: (await owner.me()).id, role: 'MANAGER' }] })
    // No reload: the past text goes with the access.
    await expect(page.getByText('10분')).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
  } finally {
    if (docId) await request.fetch(`/v1/docs/${docId}`, { method: 'DELETE', headers: HEADERS })
  }
})

test('the history works by keyboard and by link, keeps a comment being written, and holds together at large sizes', async ({ page, context, request, watchPage }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const title = `e2e-history-keys-${randomUUID().slice(0, 8)}`
  const doc = await twoVersions(request, workspaceId, { title, visibility: 'WORKSPACE' })
  const root = process.env.E2E_ARTIFACTS_DIR
  const shot = async (name: string) => { if (root) await page.screenshot({ path: join(root, 'pfi348', `${name}.png`) }) }
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  const dialog = page.getByRole('dialog')
  try {
    await logIn(page, accountA.email)
    // A comment being written stays, and nothing is asked, at both widths.
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height })
      await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
      const comment = page.getByRole('textbox', { name: /Write a comment/ })
      await comment.fill('half written')
      await page.getByRole('button', { name: 'History' }).focus()
      await page.keyboard.press('Enter')
      await expect(dialog).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(comment).toHaveValue('half written')
      await expect(page.getByRole('button', { name: 'History' })).toBeFocused()
      await comment.fill('')
    }

    // A link opened in a new tab shows the same comparison, and one Back closes only the window.
    await page.setViewportSize({ width: 1440, height: 900 })
    const tab = await context.newPage()
    watchPage(tab)
    await tab.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
    await tab.goto(`/w/${workspaceId}/docs?doc=${doc.id}&history=current&compare=1`)
    await expect(tab.getByRole('dialog').locator('.hview-text ins').first()).toBeVisible()
    await tab.goBack()
    await expect(tab.getByRole('dialog')).toHaveCount(0)
    await expect(tab.locator('.doc-content')).toContainText('김지영')
    await tab.close()

    // Keyboard only: choose a Version, then go to the next change.
    await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}&history=current`)
    await dialog.getByRole('button', { name: /^Version 1/ }).focus()
    await page.keyboard.press('Enter')
    await expect(dialog.getByRole('button', { name: /^Version 1/ })).toHaveAttribute('aria-current', 'true')
    await dialog.getByRole('button', { name: /^Saved page/ }).focus()
    await page.keyboard.press('Enter')
    await dialog.getByRole('button', { name: 'Next change' }).focus()
    await page.keyboard.press('Enter')
    await expect(dialog.locator('[data-change]').first()).toHaveAttribute('data-current', '')
    await expect(dialog.getByRole('button', { name: 'Next change' })).toBeFocused()

    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => localStorage.setItem('penfii.theme', value), theme)
      await page.reload()
      await expect(dialog.locator('.hview-text ins').first()).toBeVisible()
      expect(await lowContrast(page), theme).toEqual([])
    }
    await page.evaluate(() => localStorage.setItem('penfii.theme', 'light'))

    // Side by side where the text has 64rem, one column when the window shrinks (the change read stays), and back.
    await page.setViewportSize({ width: 1920, height: 1000 })
    await page.reload()
    await dialog.getByRole('button', { name: 'Side by side' }).click()
    await expect(dialog.locator('.hview-pair').first()).toBeVisible()
    await dialog.getByRole('button', { name: 'Next change' }).click()
    await dialog.getByRole('button', { name: 'Next change' }).click()
    await shot('wide-side-by-side')
    await page.setViewportSize({ width: 1100, height: 700 })
    await expect(dialog.locator('.hview-pair')).toHaveCount(0)
    await expect(dialog.locator('[data-change]').nth(1)).toBeInViewport()
    await page.setViewportSize({ width: 1920, height: 1000 })
    await expect(dialog.locator('.hview-pair').first()).toBeVisible()
    await dialog.getByRole('button', { name: 'Hide the list' }).click()
    await expect(dialog.locator('[data-change]').nth(1)).toBeInViewport()
    await dialog.getByRole('button', { name: 'Show the list' }).click()

    // 18px text, and 200% zoom (half the width in CSS pixels): the phone flow, nothing sideways.
    await page.evaluate(() => localStorage.setItem('penfii.display.ui', 'xlarge'))
    for (const [width, height, name] of [[960, 540, 'large-960'], [720, 450, 'zoom-200']] as const) {
      await page.setViewportSize({ width, height })
      await page.reload()
      await dialog.getByRole('button', { name: /^Saved page/ }).or(dialog.getByRole('button', { name: 'List' })).first().waitFor()
      expect(await overflow(), name).toBeLessThanOrEqual(0)
      await shot(name)
      await expect(dialog.locator('.hview.is-narrow')).toHaveCount(1)
    }
  } finally {
    await request.fetch(`/v1/docs/${doc.id}`, { method: 'DELETE', headers: HEADERS })
  }
})
