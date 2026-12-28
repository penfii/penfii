import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-242: what is being pressed does not move under the pointer. Positions are element boxes: the `layout-shift` entry
// is Chromium's only and does not count a shift right after input.

const headers = { 'x-penfii-client': '1' }

async function post(request: APIRequestContext, path: string, data: unknown): Promise<void> {
  const response = await request.post(path, { headers: { ...headers, 'idempotency-key': randomUUID() }, data })
  expect(response.status(), await response.text()).toBeLessThan(300)
}

async function box(target: Locator) {
  const found = await target.boundingBox()
  expect(found, 'the element is on screen').not.toBeNull()
  return found!
}

/** Presses the middle of `target` and leaves the button down. */
async function press(page: Page, target: Locator) {
  const at = await box(target)
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
  await page.mouse.down()
  return at
}

/** A channel of the owner's with `messages` messages, opened by a new person for whom all of them are unread. */
async function unreadChannel(page: Page, request: APIRequestContext, messages: number) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const person = await owner.newPerson(workspaceId, 'press')
  await logIn(page, person.email)
  const me = (await (await page.request.get('/v1/me', { headers })).json()) as { id: string }
  const channel = await owner.createChannel(workspaceId, `e2e-press-${tag}`)
  await owner.addChannelMember(channel.id, me.id)
  const say = (text: string) => post(request, `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: text, threadRootId: null, replyToId: null })
  for (let index = 1; index <= messages; index += 1) await say(`message ${String(index)} ${tag}`)
  return { url: `/w/${workspaceId}/c/${channel.conversationId}`, conversationId: channel.conversationId, say, tag }
}

/** Holds the "read up to here" requests until released, so the unread mark stays as long as the test needs it. */
async function holdReads(page: Page, conversationId: string): Promise<() => void> {
  let release!: () => void
  const gate = new Promise<void>((done) => { release = done })
  await page.route(`**/v1/conversations/${conversationId}/read`, async (route) => {
    if (route.request().method() === 'POST') await gate
    await route.continue()
  })
  return release
}

const column = (page: Page) => page.locator('.conversation > .column:not(.thread-column)')

for (const [name, messages] of [['a short channel', 2], ['a channel opened at the first unread message', 40]] as const) {
  test(`a row stays under the pointer while the unread mark goes, in ${name}`, async ({ page, request }) => {
    const channel = await unreadChannel(page, request, messages)
    const release = await holdReads(page, channel.conversationId)
    // A conversation is read as far as it has been on screen, so the mark goes only once the newest message has been seen.
    // A short channel sends that read (held here) at load; the long one is taken to its end, and back.
    const seen = page.waitForRequest((sent) => sent.method() === 'POST' && sent.url().endsWith(`/v1/conversations/${channel.conversationId}/read`)
      && (sent.postDataJSON() as { readThroughSeq: number }).readThroughSeq === messages)
    await page.goto(channel.url)
    const flag = column(page).locator('.unread-flag')
    await expect(flag).toBeVisible()
    const author = column(page).locator('.message .message-meta .author-link').first()
    await expect(author).toBeInViewport()
    await column(page).locator('.scroller').evaluate((element) => { element.scrollTop = element.scrollHeight })
    await seen
    await column(page).locator('.scroller').evaluate((element) => { element.scrollTop = 0 })
    await expect(author).toBeInViewport()
    const before = await press(page, author)
    release()
    await expect(flag).toHaveCount(0)
    expect(await box(author)).toEqual(before)
    await page.mouse.up()
    await expect(page.locator('.person-card')).toBeVisible()
  })
}

test('a row stays while a new message brings the unread mark and reading takes it away', async ({ page, request }) => {
  const channel = await unreadChannel(page, request, 2)
  await page.goto(channel.url)
  const flag = column(page).locator('.unread-flag')
  const rows = column(page).locator('.message')
  await expect(rows).toHaveCount(2)
  await expect(flag).toHaveCount(0)
  const release = await holdReads(page, channel.conversationId)
  const author = column(page).locator('.message .message-meta .author-link').first()
  const before = await box(author)
  await channel.say(`news ${channel.tag}`)
  await expect(rows).toHaveCount(3)
  await expect(flag).toBeVisible()
  expect(await box(author)).toEqual(before)
  await press(page, author)
  release()
  await expect(flag).toHaveCount(0)
  expect(await box(author)).toEqual(before)
  await page.mouse.up()
  await expect(page.locator('.person-card')).toBeVisible()
})

for (const width of [320, 390]) {
  for (const text of [100, 200]) {
    test(`the mark covers neither the first date nor the unread line at ${String(width)} px, text ${String(text)} %`, async ({ page, request }) => {
      await page.setViewportSize({ width, height: 700 })
      const channel = await unreadChannel(page, request, 30)
      await holdReads(page, channel.conversationId)
      await page.goto(channel.url)
      await page.addStyleTag({ content: `html { font-size: ${String(text)}% }` })
      const flag = column(page).locator('.unread-flag')
      await expect(flag).toBeVisible()
      // At the top of the history the first date line is below the mark.
      await column(page).locator('.scroller').evaluate((element) => { element.scrollTop = 0 })
      const top = await box(flag)
      expect(top.x).toBeGreaterThanOrEqual(0)
      expect(top.x + top.width).toBeLessThanOrEqual(width)
      expect((await box(column(page).locator('.day-sep span').first())).y).toBeGreaterThanOrEqual(top.y + top.height)
      // From the end of the list the button brings the unread line to rest below itself.
      await column(page).locator('.scroller').evaluate((element) => { element.scrollTop = element.scrollHeight })
      const button = column(page).getByRole('button', { name: '↑ First unread', exact: true })
      await button.click()
      const line = column(page).locator('.unread-line')
      await expect(line).toBeInViewport()
      const mark = await box(flag)
      expect((await box(line)).y).toBeGreaterThanOrEqual(mark.y + mark.height)
    })
  }
}

/**
 * The panel of a Ticket of a new Project, and a button below its title and properties: "more" beside the properties, or on a
 * phone, where they are folded into a summary line, "Show all properties" of that line.
 */
async function ticketPanel(page: Page, request: APIRequestContext, phone = false) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `e2e-press ${randomUUID().slice(0, 6)}`)
  const ticket = await owner.createTicket(project.id, 'Press me')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const panel = page.locator('.detail-panel')
  const below = phone ? panel.getByRole('button', { name: 'Show all properties', exact: true }) : panel.locator('.props-more-toggle')
  await expect(below).toBeVisible()
  // The comment box comes last and takes height from the Ticket above it: positions are measured with it there.
  await expect(panel.locator('.comment-form')).toBeVisible()
  return { panel, below, title: panel.getByRole('textbox', { name: 'Title' }), meta: panel.locator('.ticket-title-meta') }
}

test('the two hints are always there, describe their fields and move nothing on focus', async ({ page, request }) => {
  const { panel, below } = await ticketPanel(page, request)
  const due = panel.getByLabel('Due date')
  await expect(due).toHaveAccessibleDescription('The date it should be finished. Separate from the work schedule below.')
  await expect(panel.getByText('The date it should be finished.', { exact: false })).toBeVisible()
  const before = await box(below)
  await due.focus()
  expect(await box(below)).toEqual(before)
  await press(page, below)
  expect(await box(below)).toEqual(before)
  await page.mouse.up()
  await expect(below).toHaveAttribute('aria-expanded', 'true')
  await expect(panel.getByText('The requester is information only and gives no access.')).toBeVisible()
  await expect(panel.locator('[aria-describedby$="-requester"]')).toHaveAccessibleDescription('The requester is information only and gives no access.')
})

test('pressing below an edited title with a mouse keeps it in place; dragging away folds the line', async ({ page, request }) => {
  const { below, title, meta } = await ticketPanel(page, request)
  await title.click()
  await expect(meta).toBeVisible()
  const before = await press(page, below)
  expect(await box(below)).toEqual(before)
  await page.mouse.up()
  await expect(below).toHaveAttribute('aria-expanded', 'true')
  await expect(meta).toHaveCount(0)

  await title.click()
  await expect(meta).toBeVisible()
  await press(page, below)
  await page.mouse.move(2, 2)
  await page.mouse.up()
  await expect(meta).toHaveCount(0)
})

for (const width of [320, 390]) {
  test.describe(`touch at ${String(width)} px`, () => {
    test.use({ viewport: { width, height: 844 }, hasTouch: true })

    for (const text of [100, 200]) {
      test(`a tap below an edited title lands where it was aimed, text ${String(text)} %`, async ({ page, request, browserName, allowProblem }) => {
        // WebKit says this when the style below changes the text size of the open panel.
        if (browserName === 'webkit' && text !== 100) allowProblem(/^page error: ResizeObserver loop completed with undelivered notifications\.$/)
        const { panel, below, title, meta } = await ticketPanel(page, request, true)
        await page.addStyleTag({ content: `html { font-size: ${String(text)}% }` })
        await expect(below).toBeVisible()
        expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth), 'nothing is cut off at the side').toBe(true)
        const controls = panel.locator('.comment-composer').locator('button:visible, textarea:visible')
        // The box, attach, Format, emoji and Comment.
        await expect(controls).toHaveCount(5)
        expect(await controls.evaluateAll((all) => all.filter((control) => {
          const at = control.getBoundingClientRect()
          return at.left < 0 || at.top < 0 || at.right > window.innerWidth || at.bottom > window.innerHeight
        }).map((control) => control.getAttribute('aria-label') ?? control.textContent)), 'every control of the comment box is on screen').toEqual([])
        await title.tap()
        await expect(meta).toBeVisible()
        // Opening the title's line moves what is below it: the place is measured once the button is in view and at rest.
        await below.tap({ trial: true })
        // Measured in the page at the two moments: the tap itself may first scroll by a pixel to bring the button into view
        // (seen in WebKit at 200 %), so a place measured before the tap is not the place the finger lands on.
        await below.evaluate((element) => {
          for (const [type, name] of [['pointerdown', 'data-pressed-at'], ['click', 'data-clicked-at']] as const) {
            element.addEventListener(type, () => { element.setAttribute(name, String(element.getBoundingClientRect().y)) }, { once: true })
          }
        })
        await below.tap()
        await expect(below).toHaveAttribute('aria-expanded', 'true')
        expect(Number(await below.getAttribute('data-clicked-at'))).toBeCloseTo(Number(await below.getAttribute('data-pressed-at')), 0)
        await expect(meta).toHaveCount(0)
      })
    }
  })
}
