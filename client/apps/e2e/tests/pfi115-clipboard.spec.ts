import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-115: the clipboard, per engine and per kind of evidence.
 *  - Copy on a code block: a REAL write where the engine lets a test read the clipboard back (Chromium, with the clipboard
 *    permissions granted); in Firefox and WebKit the page's own answer is checked (copied, or the by-hand fallback with the value
 *    selected) because their clipboard cannot be read from here. Which of the two happened is written into the run's annotations.
 *  - A refused write: the page asks the browser, the browser says no. A test cannot make a browser refuse for real, so the
 *    refusal is SIMULATED by replacing `navigator.clipboard.writeText` with a function that rejects as a refused permission does
 *    (NotAllowedError); what is checked is the page's answer to it: "Copy failed" and the value selected for a copy by hand.
 *  - Paste of cells (an HTML table, tab-separated text) into the Doc editor: a SYNTHETIC paste event with the data a spreadsheet puts
 *    on the clipboard (text/html and text/plain), not an OS clipboard (Firefox drops the data of such an event; there the page's own
 *    clipboard write and a real Ctrl+V are used). The editor makes a Markdown table of it.
 * The real OS clipboard (another application, the platform's paste menu) is PFI-116.
 */
const CODE = `const answer = 42\nconsole.log(answer)`

async function docWithCode(page: Page, request: Parameters<typeof apiAs>[0]) {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const created = await request.post(`/v1/workspaces/${workspaceId}/docs`, { headers: { 'x-penfii-client': '1', 'content-type': 'application/json', 'idempotency-key': randomUUID() }, data: { title: `e2e-pfi115-clip-${randomUUID().slice(0, 5)}`, visibility: 'WORKSPACE', contentMd: `Some text.\n\n\`\`\`js\n${CODE}\n\`\`\`\n` } })
  expect(created.ok(), await created.text()).toBe(true)
  const doc = (await created.json()) as { id: string }
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  await expect(page.locator('.code-block')).toBeVisible()
  return { workspaceId, doc }
}

test('Copy on a code block copies the code, or says it could not and offers the value selected', async ({ page, context, request, browserName }, info) => {
  if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await docWithCode(page, request)
  const copy = page.locator('.code-block .code-copy')
  await copy.click()
  await expect.poll(async () => (await copy.textContent()) ?? '', { message: 'the button answers' }).not.toBe('Copy')
  const label = (await copy.textContent()) ?? ''
  if (browserName === 'chromium') {
    // Real: what is on the clipboard now is the code, byte for byte.
    expect(label).toBe('Copied')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CODE)
    info.annotations.push({ type: 'clipboard', description: 'chromium: real write, read back with clipboard-read granted' })
  } else if (label === 'Copied') {
    info.annotations.push({ type: 'clipboard', description: `${browserName}: the page reports Copied (the clipboard cannot be read back from here)` })
  } else {
    expect(label).toBe('Copy failed')
    const group = page.getByRole('group', { name: 'Value to copy by hand' })
    await expect(group.getByRole('textbox')).toHaveValue(CODE)
    info.annotations.push({ type: 'clipboard', description: `${browserName}: the browser refused; the by-hand fallback was shown with the value` })
  }
})

test('a refused clipboard write: "Copy failed" and the code selected in a field to copy by hand, reachable by keyboard, dismissable', async ({ page, request }, info) => {
  info.annotations.push({ type: 'clipboard', description: 'SIMULATED refusal: navigator.clipboard.writeText replaced by a function that rejects with NotAllowedError' })
  await docWithCode(page, request)
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError')) })
  })
  await page.locator('.code-block .code-copy').click()
  await expect(page.locator('.code-block .code-copy')).toHaveText('Copy failed')
  const group = page.getByRole('group', { name: 'Value to copy by hand' })
  await expect(group).toBeVisible()
  const field = group.getByRole('textbox')
  await expect(field).toHaveValue(CODE)
  await expect(field).toBeFocused()
  // The whole value is selected, so Ctrl+C / Cmd+C copies it.
  await expect.poll(() => field.evaluate((element) => [(element as HTMLTextAreaElement).selectionStart, (element as HTMLTextAreaElement).selectionEnd])).toEqual([0, CODE.length])
  // Reachable and dismissable with the keyboard.
  const close = group.getByRole('button', { name: 'Close' })
  await close.focus()
  await page.keyboard.press('Enter')
  await expect(group).toHaveCount(0)
})

test('pasting cells (HTML table or tab-separated text) into the Doc editor makes a Markdown table', async ({ page, request }, info) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const doc = await api.createDoc(workspaceId, `e2e-pfi115-paste-${randomUUID().slice(0, 5)}`)
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = page.locator('[data-doc-editor] textarea.md-textarea')
  await editor.click()
  // Firefox builds a paste event without the data it was given: there the clipboard is filled by a click on a button the test adds
  // (a user gesture, as the clipboard API wants one) and pasted with Ctrl+V, which is a real paste of real clipboard data.
  const syntheticOk = await page.evaluate(() => {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', 'x')
    return new ClipboardEvent('paste', { clipboardData: transfer }).clipboardData?.getData('text/plain') === 'x'
  })
  info.annotations.push({ type: 'clipboard', description: syntheticOk ? 'SYNTHETIC paste event with text/html and text/plain; not the OS clipboard' : 'real paste: clipboard written by a click on a page button, pasted with Ctrl+V (this engine drops the data of a synthetic paste event)' })
  const paste = async (html: string, text: string) => {
    if (syntheticOk) {
      await editor.evaluate((element, data) => {
        const transfer = new DataTransfer()
        transfer.setData('text/html', data.html)
        transfer.setData('text/plain', data.text)
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
      }, { html, text })
      return
    }
    await page.evaluate((data) => {
      const button = document.createElement('button')
      button.id = 'e2e-fill-clipboard'
      button.textContent = 'fill clipboard'
      button.style.cssText = 'position:fixed;top:0;left:0;z-index:99999'
      button.onclick = () => { void navigator.clipboard.write([new ClipboardItem({ ...(data.html ? { 'text/html': new Blob([data.html], { type: 'text/html' }) } : {}), 'text/plain': new Blob([data.text], { type: 'text/plain' }) })]) }
      document.body.append(button)
    }, { html, text })
    await page.locator('#e2e-fill-clipboard').click()
    await page.locator('#e2e-fill-clipboard').evaluate((element) => element.remove())
    await editor.click()
    await page.keyboard.press('Control+V')
  }
  const table = '| name | role |\n| --- | --- |\n| Yuna | author |'
  await paste('<table><tbody><tr><td>name</td><td>role</td></tr><tr><td>Yuna</td><td>author</td></tr></tbody></table>', 'name\trole\nYuna\tauthor')
  await expect(editor).toHaveValue(table)
  await editor.fill('')
  await paste('', 'name\trole\nYuna\tauthor')
  await expect(editor).toHaveValue(table)
  // Text that is not cells stays text: the editor does not take the paste over.
  await editor.fill('')
  await paste('<p>plain words</p>', 'plain words')
  const kept = await editor.inputValue()
  expect(kept === '' || kept === 'plain words', `a plain paste is left to the browser (got ${JSON.stringify(kept)})`).toBe(true)
})
