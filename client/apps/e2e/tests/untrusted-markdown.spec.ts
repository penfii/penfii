import { randomUUID } from 'node:crypto'
import { type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// Untrusted Markdown in every place people read it: nothing runs, nothing leaves the app, and no element carries a handler or a
// dangerous address. The renderer comes from libraries that are updated often (react-markdown, remark, Mermaid), so the attack
// text stays here as a regression test (PFI-213 X1). `evil.test` does not exist: a request for it would be the failure.

const PAYLOAD = String.raw`[a1](javascript:alert(1)) [a2](JaVaScRiPt:alert(2)) [a3](java&#x73;cript:alert(3)) [a4](&#106;avascript:alert(4)) [a5](data:text/html;base64,PHNjcmlwdD5hbGVydCg1KTwvc2NyaXB0Pg==) [a6](vbscript:msgbox(6)) [a7](<javascript:alert(7)>) [a8]( javascript:alert(8)) [a9](java%0ascript:alert(9)) [a10](javascript&colon;alert(10)) [a11](//evil.test/x) [a12](\\evil.test) [a14](file:///etc/passwd)

<javascript:alert(11)> <data:text/html,x> <https://ok.example/path>

[ref1][r1]

[r1]: javascript:alert(12)

[titled](https://ok.example/titled "x\" onmouseover=\"alert(13)")

<img src=x onerror=alert(14)> <script>alert(15)</script> <svg onload=alert(16)> <iframe src="//evil.test/i"></iframe> <a href="javascript:alert(17)">h</a> <style>@import url(//evil.test/x.css)</style> <form action="//evil.test"><input name=x></form> <meta http-equiv=refresh content="0;url=//evil.test"> <base href="//evil.test/">

![i1](http://evil.test/a.png) ![i2](data:image/svg+xml,%3Csvg%20onload%3Dalert(18)%3E) ![i3](javascript:alert(19)) ![i4](/v1/me) ![i5](//evil.test/b.png)

${'```'}mermaid
%%{init: {"securityLevel":"loose","flowchart":{"htmlLabels":true}}}%%
graph TD
A["<img src=x onerror=alert(21)>"]-->B["<b>bold</b><script>alert(22)</script>"]
click A href "javascript:alert(23)"
click B callback
${'```'}

$$\href{javascript:alert(24)}{x}$$ $\includegraphics{http://evil.test/a.png}$`

const TITLE = '<img src=x onerror=alert(30)> title'

async function post<T>(request: APIRequestContext, path: string, data: unknown): Promise<T> {
  const response = await request.post(path, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true)
  return (await response.json()) as T
}

/** What is wrong in the page, as text: an empty list is a safe page. */
function unsafeParts(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = []
    // The head holds only what the app itself put there (its icon is a `data:` image).
    for (const element of document.body.querySelectorAll('*')) {
      for (const { name, value } of element.attributes) {
        if (/^on/i.test(name)) found.push(`${element.tagName} ${name}`)
        // A `data:` image is how a Mermaid diagram is shown; its content is looked at below.
        const diagram = element.tagName === 'IMG' && value.startsWith('data:image/svg+xml')
        if (['href', 'src', 'action', 'formaction', 'xlink:href'].includes(name) && /^\s*(javascript|vbscript|data|file):/i.test(value) && !diagram) found.push(`${element.tagName} ${name}=${value.slice(0, 60)}`)
      }
    }
    for (const element of document.querySelectorAll('.md-body :is(script, iframe, object, embed, form, meta, base, style)')) found.push(element.tagName)
    for (const image of document.querySelectorAll<HTMLImageElement>('.md-body img')) {
      const source = image.getAttribute('src') ?? ''
      if (!source.startsWith('data:image/svg+xml')) found.push(`IMG src=${source.slice(0, 60)}`)
      const svg = decodeURIComponent(source.slice(source.indexOf(',') + 1))
      for (const bad of [/<foreignObject/i, /<script/i, /javascript:/i, /\son[a-z]+\s*=/i]) if (bad.test(svg)) found.push(`diagram with ${bad.source}`)
    }
    return found
  })
}

/** The payload is on screen as far as it goes: its safe link is a link, its raw HTML is text and its diagram is drawn. */
async function expectRendered(body: Locator) {
  await expect(body.locator('a[href="https://ok.example/path"]')).toBeVisible()
  await expect(body).toContainText('<script>alert(15)</script>')
  await expect(body.getByRole('img', { name: 'Diagram' })).toBeVisible()
}

test('untrusted Markdown runs nothing and loads nothing from outside, wherever it is read', async ({ page, request }) => {
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 8)
  const project = await api.createProject(workspaceId, `E2E untrusted ${tag}`)
  const ticket = await api.createTicket(project.id, TITLE, PAYLOAD)
  await post(request, `/v1/tickets/${ticket.id}/comments`, { bodyMd: PAYLOAD })
  const channel = await api.createChannel(workspaceId, `e2e-untrusted-${tag}`)
  await post(request, `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: PAYLOAD })
  const doc = await post<{ id: string }>(request, `/v1/workspaces/${workspaceId}/docs`, { title: TITLE, visibility: 'WORKSPACE', contentMd: PAYLOAD })
  await post(request, `/v1/docs/${doc.id}/comments`, { bodyMd: PAYLOAD })

  const dialogs: string[] = []
  page.on('dialog', (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss() })
  const outside: string[] = []
  await logIn(page, accountA.email)
  const origin = new URL(page.url()).origin
  page.on('request', (sent) => { const url = new URL(sent.url()); if (url.protocol !== 'data:' && url.origin !== origin) outside.push(sent.url()) })

  // Chat: a diagram there is drawn only when the reader asks.
  await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
  const message = page.getByRole('article').locator('.md-body').first()
  await message.getByRole('button', { name: 'Draw the diagram' }).click()
  await expectRendered(message)
  expect(await unsafeParts(page), 'chat').toEqual([])

  // The Ticket: its description and the comment.
  await page.goto(`/w/${workspaceId}/tickets/${ticket.key}`)
  const onTicket = page.locator('.md-body').filter({ hasText: 'alert(15)' })
  await expect(onTicket).toHaveCount(2)
  for (const body of await onTicket.all()) {
    const draw = body.getByRole('button', { name: 'Draw the diagram' })
    await expect(draw.or(body.getByRole('img', { name: 'Diagram' }))).toBeVisible()
    if (await draw.isVisible()) await draw.click()
    await expectRendered(body)
  }
  await expect(page.getByRole('textbox', { name: /title/i }).first()).toHaveValue(TITLE)
  expect(await unsafeParts(page), 'ticket').toEqual([])

  // The Doc.
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  await expectRendered(page.locator('.doc-content .md-body'))
  expect(await unsafeParts(page), 'doc').toEqual([])

  // Following what a click can follow: web and mail addresses and paths of the app only (a picture from elsewhere is a
  // link to it), each opening elsewhere without a handle to this page.
  const links = page.locator('.doc-content .md-body a')
  await expect(links.first()).toBeVisible()
  for (const link of await links.all()) {
    // Not `//host`, which is another site.
    await expect(link).toHaveAttribute('href', /^(https?:\/\/|mailto:|\/(?![/\\]))/)
    // `noreferrer` implies `noopener`.
    await expect(link).toHaveAttribute('rel', /noreferrer/)
    await expect(link).toHaveAttribute('target', '_blank')
  }

  expect(dialogs).toEqual([])
  expect(outside).toEqual([])
})
