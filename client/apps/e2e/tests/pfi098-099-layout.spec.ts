import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-098 / PFI-099 in a real browser: a Doc whose blocks are wider than the screen keeps them scrolling inside, never the
// page; a diagram that tries to link out or carry HTML stays an image that asks for nothing; and the shared editor's toolbar
// on a phone (touch, 390 px) and a desktop: 44 px touch targets, the More menu by keyboard and by touch, the Write/Preview
// tabs and the shortcut help. Every engine of the run takes part (Chromium and WebKit in the brief); light and dark both.

const HEADERS = { 'x-penfii-client': '1' }
const SHOTS = process.env.E2E_SHOTS_DIR

const LONG_URL = `https://example.com/${'a-very-long-path-segment-'.repeat(12)}end?query=${'x'.repeat(80)}`
const CONTENT = [
  '# Wide blocks',
  '',
  `| ${Array.from({ length: 14 }, (_, i) => `column ${i + 1}`).join(' | ')} |`,
  `|${' --- |'.repeat(14)}`,
  `| ${Array.from({ length: 14 }, (_, i) => `value-${i + 1}-that-is-long`).join(' | ')} |`,
  '',
  '```ts',
  `const line = '${'long code '.repeat(40)}'`,
  '```',
  '',
  '```mermaid',
  'graph LR',
  '  A["<img src=https://evil.test/label.png onerror=alert(1)>start"] --> B[middle] --> C[end] --> D[after] --> E[last]',
  '  click A href "https://evil.test/click"',
  '  click B call alert(1)',
  '```',
  '',
  `A long address: ${LONG_URL}`,
  '',
  'Text after.',
].join('\n')

async function docWith(request: APIRequestContext, content: string): Promise<{ workspaceId: string; docId: string }> {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await api.createDoc(workspaceId, `e2e layout ${randomUUID().slice(0, 6)}`)
  const saved = await request.put(`/v1/docs/${doc.id}/content`, { headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data: { expectedRevisionNo: doc.revisionNo, title: `e2e layout ${doc.id.slice(0, 6)}`, contentMd: content } })
  expect(saved.status(), await saved.text()).toBeLessThan(300)
  return { workspaceId, docId: doc.id }
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return
  await mkdir(SHOTS, { recursive: true })
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false })
}

const pageScroll = (page: Page) => page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))

for (const [width, height] of [[390, 844], [1360, 900]] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`${width}px ${scheme}`, () => {
      test.use({ viewport: { width, height }, colorScheme: scheme, hasTouch: width < 600, isMobile: false })

      test('a Doc with a wide table, long code, a diagram and a long address never scrolls the page sideways', async ({ page, request, browserName, allowProblem }) => {
        // Mermaid cleans each label with DOMPurify, which parses it in an inert document: nothing there loads or runs, but
        // Chromium still logs the label's onerror attribute as a blocked inline handler. Only that message is allowed; a
        // blocked load of the label's address in the page itself is caught below as a CSP violation and fails the test.
        allowProblem(/Executing inline event handler violates the following Content Security Policy directive/)
        await page.addInitScript(() => {
          const seen: string[] = []
          ;(window as unknown as { __violations: string[] }).__violations = seen
          document.addEventListener('securitypolicyviolation', (event) => seen.push(`${event.effectiveDirective} ${event.blockedURI}`))
        })
        const { workspaceId, docId } = await docWith(request, CONTENT)
        const outside: string[] = []
        page.on('request', (sent) => { if (sent.url().includes('evil.test')) outside.push(sent.url()) })
        page.on('dialog', (dialog) => { outside.push(`dialog: ${dialog.message()}`); void dialog.dismiss() })
        await logIn(page, accountA.email)
        await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
        const body = page.locator('.doc-content .md-body')
        await expect(body.getByRole('heading', { name: 'Wide blocks' })).toBeVisible()
        if (scheme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
        else await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark')

        // The diagram is drawn as an image (no links, no HTML) and asked nothing of evil.test.
        const diagram = body.locator('.md-diagram img')
        await expect(diagram).toBeVisible()
        await expect.poll(() => diagram.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
        await expect(body.locator('.md-diagram a, .md-diagram svg, .md-diagram foreignObject')).toHaveCount(0)

        // The table and the code scroll inside their own box; the address breaks inside the text column.
        const table = body.locator('.md-scroll').filter({ has: page.locator('table') })
        expect(await table.evaluate((box) => box.scrollWidth > box.clientWidth)).toBe(true)
        // The long line is kept whole and scrolls inside the code block (some element of it scrolls sideways).
        const code = body.locator('.code-block').first()
        expect(await code.evaluate((block) => [block, ...block.querySelectorAll('*')].some((box) => /auto|scroll/.test(getComputedStyle(box).overflowX) && box.scrollWidth > box.clientWidth))).toBe(true)
        const link = body.getByRole('link', { name: LONG_URL })
        await expect(link).toHaveAttribute('href', LONG_URL)
        const [linkBox, bodyBox] = await Promise.all([link.boundingBox(), body.boundingBox()])
        expect(linkBox!.x + linkBox!.width).toBeLessThanOrEqual(bodyBox!.x + bodyBox!.width + 1)

        const { scroll, client } = await pageScroll(page)
        expect(scroll).toBeLessThanOrEqual(client)
        await shot(page, `doc-${browserName}-${width}-${scheme}`)
        expect(outside).toEqual([])
        const violations = await page.evaluate(() => (window as unknown as { __violations: string[] }).__violations)
        expect(violations.filter((violation) => violation.includes('evil.test'))).toEqual([])
      })

      test('the Doc editor toolbar: 44px touch targets, More by keyboard and touch, Write/Preview tabs and the shortcut help', async ({ page, request, browserName }) => {
        const { workspaceId, docId } = await docWith(request, 'Some **text**.')
        await logIn(page, accountA.email)
        await page.goto(`/w/${workspaceId}/docs?doc=${docId}`)
        await page.getByRole('button', { name: 'Edit', exact: true }).click()
        const editor = page.locator('[data-doc-editor]')
        await expect(editor.locator('textarea.md-textarea')).toBeVisible()
        const toolbar = editor.locator('.md-toolbar')
        const buttons = toolbar.locator('button:visible')
        const sizes = await buttons.evaluateAll((all) => all.map((button) => { const box = button.getBoundingClientRect(); return { label: button.getAttribute('aria-label') ?? button.textContent, width: box.width, height: box.height } }))
        expect(sizes.length).toBeGreaterThan(0)
        if (width < 600) {
          expect(sizes.filter((size) => size.width < 43.99 || size.height < 43.99)).toEqual([])
        }
        // Nothing in the toolbar is cut off at the edge of the editor.
        const toolbarBox = await toolbar.boundingBox()
        const right = await buttons.evaluateAll((all) => Math.max(...all.map((button) => button.getBoundingClientRect().right)))
        expect(right).toBeLessThanOrEqual(toolbarBox!.x + toolbarBox!.width + 1)
        expect((await pageScroll(page)).scroll).toBeLessThanOrEqual((await pageScroll(page)).client)
        await shot(page, `editor-${browserName}-${width}-${scheme}`)

        const more = toolbar.getByRole('button', { name: 'More' })
        if (await more.count()) {
          // Keyboard: Enter opens it and puts the focus in it, the arrows move, Escape gives the focus back.
          await more.focus()
          await page.keyboard.press('Enter')
          const menu = editor.getByRole('menu', { name: 'More' })
          await expect(menu).toBeVisible()
          const items = menu.getByRole('menuitem')
          await expect(items.first()).toBeFocused()
          if ((await items.count()) > 1) {
            await page.keyboard.press('ArrowDown')
            await expect(items.nth(1)).toBeFocused()
          }
          await page.keyboard.press('Escape')
          await expect(menu).toBeHidden()
          await expect(more).toBeFocused()
          // The editor (and the page) stays in edit mode: Escape belonged to the menu.
          await expect(editor.locator('textarea.md-textarea')).toBeVisible()
          if (width < 600) {
            // Touch: a tap opens it, a tap outside closes it.
            await more.tap()
            await expect(menu).toBeVisible()
            const menuSizes = await items.evaluateAll((all) => all.map((item) => item.getBoundingClientRect().height))
            expect(menuSizes.filter((h) => h < 43.99)).toEqual([])
            await shot(page, `more-${browserName}-${width}-${scheme}`)
            // Outside the menu (the menu may lie over the text box on a phone).
            await page.getByRole('textbox', { name: 'Document title' }).tap()
            await expect(menu).toBeHidden()
          }
        } else {
          expect(width).toBeGreaterThan(600)
        }

        // Write/Preview: the arrow key moves the selection and the focus.
        const write = editor.getByRole('tab', { name: 'Write' })
        const preview = editor.getByRole('tab', { name: 'Preview' })
        await write.focus()
        await page.keyboard.press('ArrowRight')
        await expect(preview).toBeFocused()
        await expect(preview).toHaveAttribute('aria-selected', 'true')
        await expect(editor.locator('.md-body strong')).toHaveText('text')
        await page.keyboard.press('Home')
        await expect(write).toBeFocused()

        // The shortcut help opens at the editor section, also while previewing.
        await preview.click()
        // A wide toolbar shows the help button. A touch screen does not offer the shortcut help at all (it is hidden there: a
        // phone has no keyboard to learn), neither on the toolbar nor in More, also while previewing.
        const help = editor.getByRole('button', { name: 'Keyboard shortcuts' })
        if (await help.count()) {
          await help.click()
          const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
          await expect(dialog).toBeVisible()
          await expect(dialog.getByRole('heading', { name: 'Editor' })).toBeInViewport()
          await expect(dialog).not.toContainText('Underline')
          await shot(page, `help-${browserName}-${width}-${scheme}`)
          await page.keyboard.press('Escape')
          await expect(dialog).toBeHidden()
        } else {
          await toolbar.getByRole('button', { name: 'More' }).click()
          await expect(editor.getByRole('menu', { name: 'More' }).getByRole('menuitem', { name: /Keyboard shortcuts/ })).toBeHidden()
          await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0)
        }
      })

      test('a file dragged over the chat composer shows the drop overlay over the whole composer', async ({ page, request, browserName }) => {
        const api = await apiAs(request, accountA.email)
        const workspaceId = await api.workspaceId()
        const channel = await api.createChannel(workspaceId, `e2e-drop-${Date.now()}`)
        await logIn(page, accountA.email)
        await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
        const composer = page.locator('.composer')
        await expect(composer.getByRole('textbox', { name: /message/i })).toBeVisible()
        await composer.evaluate((element) => {
          const data = new DataTransfer()
          data.items.add(new File(['e2e'], 'e2e-drop.txt', { type: 'text/plain' }))
          element.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: data }))
          element.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }))
        })
        const overlay = composer.locator('.file-drop-overlay')
        await expect(overlay).toBeVisible()
        await shot(page, `drop-${browserName}-${width}-${scheme}`)
        const [over, frame] = await Promise.all([overlay.boundingBox(), composer.boundingBox()])
        // The overlay fills the composer's frame (inside its border), not one row of its grid.
        const border = await composer.evaluate((element) => parseFloat(getComputedStyle(element).borderTopWidth))
        expect(Math.abs(over!.y - (frame!.y + border))).toBeLessThanOrEqual(1)
        expect(Math.abs(over!.height - (frame!.height - 2 * border))).toBeLessThanOrEqual(1)
        expect(Math.abs(over!.width - (frame!.width - 2 * border))).toBeLessThanOrEqual(1)
        await composer.evaluate((element) => element.dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() })))
        await expect(overlay).toBeHidden()
      })
    })
  }
}
