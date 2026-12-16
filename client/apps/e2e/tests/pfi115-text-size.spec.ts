import { randomUUID } from 'node:crypto'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

/**
 * PFI-115, 200 % TEXT size (not page zoom): Firefox's own "default font size" preference, the setting a person changes under
 * Settings > Fonts, is set to twice the default (32 px). The page's root font size really becomes 32 px, every rem-based size follows,
 * and the window stays 1280 x 720 CSS px. Chromium and WebKit cannot be started with a text size from a test (a seeded Chromium
 * preference was ignored by the headless build), so they keep the font-size substitute of `pfi094-responsive.spec.ts`.
 */
test.use({ launchOptions: { firefoxUserPrefs: { 'font.size.variable.x-western': 32, 'font.minimum-size.x-western': 0 } } })

test('at a real 200 % default font size the representative screens do not scroll sideways', async ({ page, request, browserName }, info) => {
  test.skip(browserName !== 'firefox', 'the text-size preference is set for Firefox only; Chromium and WebKit use the font-size substitute of pfi094-responsive')
  test.slow()
  const api = await apiAs(request, accountA.email)
  const workspaceId = await api.workspaceId()
  const project = await api.createProject(workspaceId, `e2e-pfi115-text-${randomUUID().slice(0, 5)}`)
  const ticket = await api.createTicket(project.id, 'A Ticket at 200 % text')
  const channel = await api.createChannel(workspaceId, `e2e-pfi115-text-${randomUUID().slice(0, 5)}`)
  await logIn(page, accountA.email)
  const w = `/w/${workspaceId}`
  const screens: Array<[string, string]> = [
    ['home', w],
    ['board', `${w}/projects/${project.id}/work?layout=board`],
    ['ticket', `${w}/projects/${project.id}/work?panel=ticket:${ticket.id}`],
    ['docs', `${w}/docs`],
    ['channel', `${w}/c/${channel.conversationId}`],
    ['settings', `${w}/settings`],
    ['automation', `${w}/automation`],
  ]
  const rows: string[] = []
  for (const [name, path] of screens) {
    await page.goto(path)
    await expect(page.getByRole('main').first()).toBeVisible()
    await page.waitForLoadState('networkidle')
    const facts = await page.evaluate(() => {
      const root = document.scrollingElement ?? document.documentElement
      return { rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize), width: window.innerWidth, overflow: Math.max(0, root.scrollWidth - window.innerWidth) }
    })
    expect(facts.rootFont, `${name}: the root font size is the 200 % one`).toBe(32)
    expect(facts.width, `${name}: the window is still 1280 CSS px`).toBe(1280)
    expect(facts.overflow, `${name}: the page scrolls sideways by`).toBe(0)
    rows.push(`${name}: root ${facts.rootFont}px, overflow ${facts.overflow}`)
    await page.screenshot({ path: info.outputPath(`pfi115-text200-${name}.png`) })
  }
  info.annotations.push({ type: 'text-size', description: `real Firefox 200 % default font size: ${rows.join('; ')}` })
})
