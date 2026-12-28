import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-094 / PFI-087 (P7): Markdown content at the width extremes, in both themes. A message and a Doc each hold a wide
// table, a long code line, a Mermaid diagram and a long URL. At every width the page itself never scrolls sideways, the wide
// blocks scroll inside their own box, and the table header, code and links stay readable (WCAG AA contrast, 4.5:1).
// Everything is made for the test (`e2e-pfi094md-*`).
const sizes = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 1100, height: 860 },
  { width: 1360, height: 900 },
  { width: 3840, height: 2160 },
]
const qaName = (kind: string) => `e2e-pfi094md-${kind}-${randomUUID().slice(0, 8)}`

const columns = Array.from({ length: 24 }, (_, index) => `Column ${String(index + 1).padStart(2, '0')} heading`)
const LONG_URL = `https://example.com/${'segment-without-a-break-'.repeat(16)}end`
const CONTENT = [
  '## Wide content',
  '',
  `| ${columns.join(' | ')} |`,
  `| ${columns.map(() => '---').join(' | ')} |`,
  `| ${columns.map((_, index) => `value ${index + 1} in a cell`).join(' | ')} |`,
  '',
  '```ts',
  `const longLine = ${JSON.stringify('x'.repeat(1200))} // a comment after a very long line of code`,
  'function add(a: number, b: number): number { return a + b }',
  '```',
  '',
  '```mermaid',
  'graph LR',
  '  A[Start] --> B[Collect the requirements] --> C[Write the design] --> D[Review] --> E[Build] --> F[Release]',
  '```',
  '',
  `A long address: ${LONG_URL}`,
  '',
].join('\n')

async function seed(page: Page) {
  await logIn(page, accountA.email)
  const api = new Api(page.request)
  const workspaceId = await api.workspaceId()
  const channel = await api.createChannel(workspaceId, qaName('chat'))
  const message = await page.request.post(`/v1/conversations/${channel.conversationId}/messages`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: CONTENT },
  })
  expect(message.status()).toBe(201)
  const doc = await page.request.post(`/v1/workspaces/${workspaceId}/docs`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { title: qaName('doc'), visibility: 'WORKSPACE', contentMd: CONTENT },
  })
  expect(doc.status()).toBe(201)
  const { id: docId } = await doc.json() as { id: string }
  return {
    chat: `/w/${workspaceId}/c/${channel.conversationId}`,
    doc: `/w/${workspaceId}/docs?doc=${docId}`,
  }
}

/**
 * Every finding of one body: what overflows the window, what does not scroll inside, and every colour pair under 4.5:1.
 * `layout` covers the page, the blocks, the table header, the code block's own text and the links; `tokens` the syntax colours.
 */
function inspect(body: Locator) {
  return body.evaluate((root) => {
    type Rgba = [number, number, number, number]
    const parse = (value: string): Rgba => {
      const parts = value.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0]
      return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? parts[3] ?? 1 : 1]
    }
    const over = (top: Rgba, bottom: Rgba): Rgba => {
      const alpha = top[3] + bottom[3] * (1 - top[3])
      if (alpha === 0) return [0, 0, 0, 0]
      const mix = (index: number) => (top[index] * top[3] + bottom[index] * bottom[3] * (1 - top[3])) / alpha
      return [mix(0), mix(1), mix(2), alpha]
    }
    // The colour the text is drawn on: the element's and its ancestors' backgrounds, stacked, over white.
    const background = (element: Element): Rgba => {
      const layers: Rgba[] = []
      for (let node: Element | null = element; node; node = node.parentElement) layers.push(parse(getComputedStyle(node).backgroundColor))
      return layers.reverse().reduce<Rgba>((below, layer) => over(layer, below), [255, 255, 255, 1])
    }
    const luminance = ([r, g, b]: Rgba) => {
      const channel = (value: number) => {
        const c = value / 255
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
    }
    const contrast = (element: Element) => {
      const bg = background(element)
      const fg = over(parse(getComputedStyle(element).color), bg)
      const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a)
      return (light + 0.05) / (dark + 0.05)
    }
    const width = document.documentElement.clientWidth
    const problems: string[] = []
    if (document.documentElement.scrollWidth > width) problems.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${width}`)
    const blocks: Array<[string, Element | null]> = [
      ['table', root.querySelector('table')?.closest('.md-scroll') ?? null],
      ['code', root.querySelector('.code-block')],
      ['diagram', root.querySelector('.md-diagram')],
      ['link', [...root.querySelectorAll('a')].find((link) => link.textContent?.startsWith('https://example.com/')) ?? null],
    ]
    for (const [name, element] of blocks) {
      if (!element) {
        problems.push(`${name} is missing`)
        continue
      }
      const box = element.getBoundingClientRect()
      if (box.left < -0.5 || box.right > width + 0.5) problems.push(`${name} leaves the window: ${box.left}..${box.right} of ${width}`)
    }
    const tableBox = blocks[0][1]
    if (tableBox && !(tableBox.scrollWidth > tableBox.clientWidth && getComputedStyle(tableBox).overflowX === 'auto')) problems.push('the table does not scroll inside its box')
    const code = root.querySelector('.code-block-content')
    if (code && !(code.scrollWidth > code.clientWidth)) problems.push('the code does not scroll inside its box')
    const readable: Array<[string, Element]> = [
      ...[...root.querySelectorAll('th')].slice(0, 1).map((element): [string, Element] => ['th', element]),
      ...[...root.querySelectorAll('.code-block')].map((element): [string, Element] => ['code block', element]),
      ...[...root.querySelectorAll('a')].map((element): [string, Element] => ['a', element]),
    ]
    const lowContrast = (list: Array<[string, Element]>) => list.flatMap(([name, element]) => {
      const ratio = contrast(element)
      return ratio < 4.5 ? [`${name} contrast ${ratio.toFixed(2)} (${getComputedStyle(element).color} on ${background(element).map(Math.round).join(',')})`] : []
    })
    problems.push(...lowContrast(readable))
    const tokens = lowContrast([...root.querySelectorAll('.code-block-content span[style]')].map((element): [string, Element] => [`token ${JSON.stringify(element.textContent?.slice(0, 16) ?? '')}`, element]))
    return { layout: problems, tokens }
  })
}

async function openBody(page: Page, theme: 'light' | 'dark', where: string, path: string) {
  await page.goto(path)
  // The dark theme sets `data-theme="dark"`; the light theme is the default and sets nothing.
  if (theme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  else await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark')
  const body = where === 'chat'
    ? page.locator('.md-body').filter({ hasText: 'A long address' }).first()
    : page.locator('.doc-content .md-body').first()
  await expect(body).toContainText('Column 24 heading')
  // A diagram from a message is drawn only when the reader asks; a Doc draws it at once.
  if (where === 'chat') await body.getByRole('button', { name: 'Draw the diagram' }).click()
  await expect(body.locator('.md-diagram img')).toBeVisible()
  await expect(body.locator('.code-block-content span[style]').first()).toBeAttached()
  await body.locator('table').scrollIntoViewIfNeeded()
  return body
}

for (const theme of ['light', 'dark'] as const) {
  test(`Markdown tables, code, diagrams and long URLs fit every width in ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize(sizes[0])
    await page.emulateMedia({ colorScheme: theme })
    const paths = await seed(page)
    for (const size of sizes) {
      await page.setViewportSize(size)
      for (const [where, path] of Object.entries(paths)) {
        const body = await openBody(page, theme, where, path)
        const { layout } = await inspect(body)
        if (layout.length) await testInfo.attach(`${where}-${size.width}-${theme}`, { body: await page.screenshot(), contentType: 'image/png' })
        expect.soft(layout, `${where} at ${size.width}x${size.height} in ${theme}`).toEqual([])
      }
    }
  })

  test(`syntax colours in a code block are readable in ${theme}`, async ({ page }) => {
    await page.setViewportSize(sizes[3])
    await page.emulateMedia({ colorScheme: theme })
    const paths = await seed(page)
    for (const [where, path] of Object.entries(paths)) {
      const { tokens } = await inspect(await openBody(page, theme, where, path))
      expect.soft(tokens, `${where} in ${theme}`).toEqual([])
    }
  })
}
