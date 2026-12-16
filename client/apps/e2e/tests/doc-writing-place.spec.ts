import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// Writing a long Doc keeps the writer's place (QA qa1 CC-10, CC-12 to CC-15; decision M39). Every page here is made for the
// test (`e2e-doc-place-*`).
const HEADERS = { 'x-penfii-client': '1' }

async function makeDoc(request: APIRequestContext, workspaceId: string, contentMd: string): Promise<{ id: string }> {
  const response = await request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { ...HEADERS, 'idempotency-key': randomUUID() },
    data: { title: `e2e-doc-place-${Date.now()}-${randomUUID().slice(0, 6)}`, visibility: 'WORKSPACE', contentMd },
  })
  expect(response.ok()).toBe(true)
  return (await response.json()) as { id: string }
}

/** Twenty sections of eight paragraphs: far longer than a window. */
const LONG = Array.from({ length: 20 }, (_, section) => [
  `## Section ${String(section + 1)}`,
  ...Array.from({ length: 8 }, (_, line) => `Paragraph ${String(section + 1)}.${String(line + 1)} of the long page.`),
].join('\n\n')).join('\n\n')

/** Where the caret's line is drawn in the window (its top), measured with a copy of the text box. */
function caretTop(editor: Locator): Promise<number> {
  return editor.evaluate((area: HTMLTextAreaElement) => {
    const mirror = document.createElement('div')
    const style = getComputedStyle(area)
    for (const name of ['font', 'padding', 'width', 'lineHeight', 'letterSpacing', 'boxSizing', 'borderWidth', 'borderStyle'] as const) mirror.style[name] = style[name]
    mirror.style.position = 'absolute'
    mirror.style.visibility = 'hidden'
    mirror.style.whiteSpace = 'pre-wrap'
    mirror.style.overflowWrap = 'break-word'
    mirror.textContent = area.value.slice(0, area.selectionStart)
    const marker = document.createElement('span')
    marker.textContent = '|'
    mirror.append(marker)
    document.body.append(mirror)
    const top = area.getBoundingClientRect().top + marker.offsetTop - area.scrollTop
    mirror.remove()
    return top
  })
}

const caretLine = (editor: Locator) => editor.evaluate((area: HTMLTextAreaElement) => {
  const start = area.value.lastIndexOf('\n', area.selectionStart - 1) + 1
  const end = area.value.indexOf('\n', area.selectionStart)
  return area.value.slice(start, end === -1 ? undefined : end)
})

async function open(page: Page, request: APIRequestContext): Promise<string> {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await makeDoc(request, workspaceId, LONG)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  return doc.id
}

test.describe('Writing a long Doc keeps the place', () => {
  test('Edit opens at the part being read, the box grows instead of scrolling, and Preview shows the place being written', async ({ page, request }) => {
    await page.setViewportSize({ width: 1366, height: 768 })
    await open(page, request)
    await expect(page.locator('.doc-content .md-body p', { hasText: 'Paragraph 12.3 ' })).toBeVisible()
    // Read on to the middle of section 12: its third paragraph starts a pixel under the top bar, so the paragraph before it is wholly
    // above the bar. (Not 16 px under it: the gap between paragraphs is 8 px, so the one before showed 8.5 px under the bar, right at
    // the 8 px that counts a paragraph as read, and WebKit rounds scrollTop down to a whole pixel and read the wrong one.)
    await page.evaluate(() => {
      const target = [...document.querySelectorAll('.doc-content .md-body > p')].find((element) => element.textContent!.startsWith('Paragraph 12.3 '))!
      let scroller = target.parentElement!
      while (scroller.scrollHeight <= scroller.clientHeight || !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement!
      const bar = document.querySelector('.doc-topbar')!.getBoundingClientRect().bottom
      scroller.scrollTop += target.getBoundingClientRect().top - bar - 1
    })
    const reading = await page.evaluate(() => {
      const bar = document.querySelector('.doc-topbar')!.getBoundingClientRect().bottom
      return [...document.querySelectorAll('.doc-content .md-body > *')].find((element) => element.getBoundingClientRect().bottom > bar + 8)!.textContent!
    })
    expect(reading).toMatch(/^Paragraph 12\.3 /)

    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('[data-doc-editor] textarea.md-textarea')
    await expect(editor).toBeFocused()
    // The caret is on the paragraph that was being read, drawn in the window under the editor's tools.
    expect(await caretLine(editor)).toBe(reading)
    const tools = await page.locator('[data-doc-editor] .md-top').boundingBox()
    const top = await caretTop(editor)
    expect(top).toBeGreaterThanOrEqual(tools!.y + tools!.height - 1)
    expect(top).toBeLessThan(768 - 40)
    // The box holds the whole page: it never scrolls inside (CC-10).
    expect(await editor.evaluate((area) => area.scrollHeight - area.clientHeight)).toBeLessThanOrEqual(1)

    await page.keyboard.press('End')
    await page.keyboard.type(' WRITTEN-HERE')
    const before = await caretTop(editor)
    await page.locator('[data-doc-editor]').getByRole('tab', { name: 'Preview' }).click()
    const written = page.locator('[data-doc-editor] .md-preview p', { hasText: 'WRITTEN-HERE' })
    await expect(written).toBeInViewport()
    await expect.poll(async () => Math.abs((await written.boundingBox())!.y - before)).toBeLessThan(40)

    // Back in Write: the same place, the caret where it was, and the writing goes on.
    await page.locator('[data-doc-editor]').getByRole('tab', { name: 'Write' }).click()
    await expect(editor).toBeFocused()
    expect(Math.abs(await caretTop(editor) - before)).toBeLessThan(2)
    expect(await caretLine(editor)).toBe(`${reading} WRITTEN-HERE`)
  })

  test('Edit on a long Doc that was not scrolled starts at its top', async ({ page, request }) => {
    await page.setViewportSize({ width: 1366, height: 768 })
    await open(page, request)
    const first = page.locator('.doc-content .md-body > *').first()
    await expect(first).toBeInViewport()
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('[data-doc-editor] textarea.md-textarea')
    await expect(editor).toBeFocused()
    expect(await editor.evaluate((area: HTMLTextAreaElement) => area.selectionStart)).toBe(0)
    const top = await caretTop(editor)
    expect(top).toBeGreaterThan(0)
    expect(top).toBeLessThan(768 - 40)
  })

  test('Save and Ctrl+S keep the writer in the text; Ctrl+Enter saves and finishes; changes left unsaved are offered back, never silently', async ({ page, request }) => {
    const docId = await open(page, request)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const editor = page.locator('[data-doc-editor] textarea.md-textarea')
    await editor.press('ControlOrMeta+End')
    await page.keyboard.type('\n\nFirst addition.')
    const status = page.locator('#doc-edit-status')

    await page.keyboard.press('ControlOrMeta+s')
    await expect(status).toHaveText(/^Saved · /)
    await expect(editor).toBeFocused()
    await page.keyboard.type(' Second addition.')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(status).toHaveText(/^Saved · /)
    await expect(editor).toBeFocused()
    expect(await caretLine(editor)).toBe('First addition. Second addition.')

    // Left unsaved and reloaded: the read view says so and offers the changes back.
    await page.keyboard.type(' Unsaved words.')
    page.once('dialog', (dialog) => void dialog.accept())
    await page.reload()
    const banner = page.locator('.doc-banner', { hasText: 'This browser holds changes you did not save' })
    await expect(banner).toBeVisible()
    await expect(page.locator('.doc-content')).not.toContainText('Unsaved words.')
    await banner.getByRole('button', { name: 'Continue editing' }).click()
    await expect(editor).toHaveValue(/Second addition\. Unsaved words\.$/)
    await expect(page.getByText(/Continuing the changes you left unsaved/)).toBeVisible()

    await editor.press('ControlOrMeta+Enter')
    await expect(page.locator('.doc-content')).toContainText('First addition. Second addition. Unsaved words.')
    await expect(banner).toHaveCount(0)
    const saved = await request.get(`/v1/docs/${docId}`, { headers: HEADERS })
    expect(((await saved.json()) as { contentMd: string }).contentMd.endsWith('First addition. Second addition. Unsaved words.')).toBe(true)
  })
})
