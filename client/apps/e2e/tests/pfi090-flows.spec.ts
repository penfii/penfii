import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { APIRequestContext, Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { expect, test } from '../support/test'

// PFI-090 #5: what a person does on Home, in the messenger and with the global navigation works at every size the contract
// tests (a phone, a narrow window, a low laptop, a wide screen), for each kind of person: the workspace owner (Project admin),
// a workspace member (Project editor) and a workspace member who only reads the Project. Each run goes Home, moves through
// the global navigation, searches for a message, opens it from the result, joins the channel if they are not in it, types
// and sends a reply, and finds it in the channel; at no step may the page scroll sideways or hide the control it needs.
// The layout of every route at these sizes is measured by pfi088-layout-inventory.spec.ts; this spec runs the flows.
// The three people are made for this spec (`beforeAll`), so that marking an Inbox read and writing a DM change nobody else's
// state: the shared accounts of other specs keep what they have, and this spec does not start from what they left.

const SIZES = [
  { name: 'mobile 390×844', width: 390, height: 844 },
  { name: 'narrow 768×1024', width: 768, height: 1024 },
  { name: 'low 1366×600', width: 1366, height: 600 },
  { name: 'wide 1920×950', width: 1920, height: 950 },
] as const
const PEOPLE = [
  { who: 'owner (Project admin)', workspaceRole: 'OWNER', role: null },
  { who: 'member (Project editor)', workspaceRole: 'MEMBER', role: 'EDITOR' },
  { who: 'member (Project viewer)', workspaceRole: 'MEMBER', role: 'VIEWER' },
] as const
/** Each person's address, in the order of PEOPLE, filled in by `beforeAll`. */
const emails: string[] = []

/** One channel per run (size and person), each with its own message to find: a public channel cannot be left, so every
 * run of a person who is not the owner meets a channel they are not in yet. */
type Run = { channelId: string; conversationId: string; token: string }
let workspaceId = ''
const runs = new Map<string, Run>()
const runKey = (size: string, email: string) => `${size}|${email}`
const ids: Record<string, string> = {}

test.beforeAll(async ({ request }) => {
  const api = await apiAs(request, accountA.email)
  workspaceId = await api.workspaceId()
  const tag = randomUUID().slice(0, 8)
  const project = await api.createProject(workspaceId, `e2e-pfi090-${tag}`)
  for (const [p, person] of PEOPLE.entries()) {
    const made = await api.newPerson(workspaceId, `pfi090-${tag}-${String(p)}`, person.workspaceRole)
    emails[p] = made.email
    // Signing in as them (to read their id) replaces this context's session, so the owner signs in again.
    const id = (await (await apiAs(request, made.email)).me()).id
    ids[made.email] = id
    await api.login(accountA.email)
    if (!person.role) continue
    const grant = await request.put(`/v1/projects/${project.id}/grants/${id}`, { headers: { 'x-penfii-client': '1' }, data: { role: person.role } })
    expect(grant.ok()).toBe(true)
  }
  // The owner's channels are made by the owner (a member of their own channel, who finds no Join button there); the others'
  // by Alpha, so the two members meet a public channel they are not in. The request context signs in as the maker for each.
  for (const maker of [accountA.email, emails[0]]) {
    await apiAs(request, maker)
    for (const [s, size] of SIZES.entries()) {
      for (const p of PEOPLE.keys()) {
        if ((maker === emails[0]) !== (p === 0)) continue
        const channel = await api.createChannel(workspaceId, `e2e-pfi090-${tag}-${String(s)}${String(p)}`)
        const token = `pfi090find${tag}s${String(s)}p${String(p)}`
        const posted = await request.post(`/v1/conversations/${channel.conversationId}/messages`, {
          headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
          data: { bodyMd: `e2e-pfi090 the message to find: ${token}`, threadRootId: null, replyToId: null },
        })
        expect(posted.status()).toBe(201)
        runs.set(runKey(size.name, emails[p]), { channelId: channel.id, conversationId: channel.conversationId, token })
      }
    }
  }
  // Indexing is asynchronous: each run's search needs its message to be found already, by the person who searches.
  for (const [p, person] of PEOPLE.entries()) {
    // Signs the shared request context in as that person, so the search below is theirs.
    await apiAs(request, emails[p])
    for (const size of SIZES) {
      const { token } = runs.get(runKey(size.name, emails[p])) as Run
      await expect.poll(async () => {
        const found = await request.get(`/v1/workspaces/${workspaceId}/search?q=${token}&kind=message`, { headers: { 'x-penfii-client': '1' } })
        // The token is the message's own, so any result is that message (the answer also repeats the query, so its text
        // alone proves nothing, and the excerpt splits the token where it marks the match).
        return found.ok() ? (((await found.json()) as { results?: unknown[] }).results?.length ?? 0) > 0 : false
      }, { message: `${person.who} finds ${token}` }).toBe(true)
    }
  }
})

/**
 * Sets whether the person has unread Inbox items, which put a badge in the Inbox link's name ("Inbox 1 unread"). Other specs
 * in the same stack leave items or not, so the flow must work either way: half the runs get one (another person writes to
 * them in a DM), the other half read everything first.
 */
async function setUnreadInbox(request: APIRequestContext, email: string, unread: boolean) {
  if (!unread) {
    await apiAs(request, email)
    const read = await request.post(`/v1/workspaces/${workspaceId}/inbox/commands/read-all`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: {} })
    expect(read.ok(), await read.text()).toBe(true)
    expect(await unreadCount(request), `${email} has no unread Inbox item`).toBe(0)
    return
  }
  // Somebody else of the three writes to them: the owner to the others, a member to the owner.
  const sender = email === emails[0] ? emails[1] : emails[0]
  await apiAs(request, sender)
  const dm = await request.post(`/v1/workspaces/${workspaceId}/dms`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { userIds: [ids[sender], ids[email]] } })
  expect(dm.ok(), await dm.text()).toBe(true)
  const { id } = (await dm.json()) as { id: string }
  const posted = await request.post(`/v1/conversations/${id}/messages`, {
    headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() },
    data: { bodyMd: `e2e-pfi090 unread note ${randomUUID().slice(0, 6)}`, threadRootId: null, replyToId: null },
  })
  expect(posted.status()).toBe(201)
  await apiAs(request, email)
  await expect.poll(() => unreadCount(request), { message: `${email} has an unread Inbox item` }).toBeGreaterThan(0)
}

async function unreadCount(request: APIRequestContext) {
  const inbox = await request.get(`/v1/workspaces/${workspaceId}/inbox?state=unread&limit=1`, { headers: { 'x-penfii-client': '1' } })
  expect(inbox.ok()).toBe(true)
  return ((await inbox.json()) as { unreadCount?: number }).unreadCount ?? 0
}

/** The page never scrolls sideways (contract §3). */
async function noSidewaysPage(page: Page, step: string) {
  const overflow = await page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement
    return root.scrollWidth - window.innerWidth
  })
  expect(overflow, `${step}: the page scrolls sideways`).toBeLessThanOrEqual(1)
}

for (const [s, size] of SIZES.entries()) {
  for (const [p, person] of PEOPLE.entries()) {
    // Every size and every person meets both: with an unread Inbox item (a badge on the Inbox link) and without.
    const unread = (s + p) % 2 === 0
    test(`${person.who} at ${size.name}${unread ? ' with an unread Inbox item' : ''}: Home, global navigation, search, typing and sending`, async ({ page, request }) => {
      const phone = size.width <= 640
      const email = emails[p]
      const { token, conversationId } = runs.get(runKey(size.name, email)) as Run
      const owner = p === 0
      await setUnreadInbox(request, email, unread)
      await page.setViewportSize({ width: size.width, height: size.height })
      await logIn(page, email)

      // Home.
      await page.goto(`/w/${workspaceId}`)
      const shell = page.locator(phone ? '.mobile-shell' : '.product-shell')
      await expect(shell).toBeVisible()
      await expect(page.locator('.home-columns')).toBeVisible()
      await noSidewaysPage(page, 'Home')

      // The global navigation: the bottom tabs on a phone, the rail elsewhere; each area opens and is marked current.
      // Links are found by where they go: their names carry badges ("Inbox 1 unread") that depend on what happened before.
      const nav = page.getByRole('navigation', { name: phone ? 'Main menu' : 'Workspace' })
      const to = (path: string) => nav.locator(`a[href="/w/${workspaceId}${path}"]`)
      if (unread) await expect(to('/inbox'), 'the unread item shows on the Inbox link').toHaveAccessibleName(/^Inbox.*unread/)
      else await expect(to('/inbox')).toHaveAccessibleName('Inbox')
      for (const [area, path] of [['Chat', '/chat'], ['Inbox', '/inbox'], ['Projects', '/projects'], ['Docs', '/docs'], ['Home', '']] as const) {
        const link = to(path)
        await expect(link, area).toHaveAccessibleName(new RegExp(`^${area}`))
        await expect(link).toBeInViewport()
        await link.click()
        await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}${path}(\\?.*)?$`))
        await expect(link).toHaveAttribute('aria-current', 'page')
        await noSidewaysPage(page, area)
      }

      // Search: from the app bar on a phone, from the rail elsewhere; typed, sent with Enter, and the message is found.
      await (phone ? page.locator('.mobile-bar').locator(`a[href="/w/${workspaceId}/search"]`) : to('/search')).click()
      const box = phone ? page.getByRole('searchbox', { name: 'Search' }) : page.getByLabel(/^Words and filters/)
      await expect(box).toBeInViewport()
      await box.fill(token)
      await box.press('Enter')
      await expect(page).toHaveURL(new RegExp(`q=${token}`))
      const hit = page.locator('.search-hit', { hasText: token }).first()
      await expect(hit).toBeVisible()
      await noSidewaysPage(page, 'Search results')

      // The result opens the channel at the message.
      await hit.getByRole('link').first().click()
      await expect(page).toHaveURL(new RegExp(`/w/${workspaceId}/c/${conversationId}`))
      await expect(page.getByRole('article').filter({ hasText: token })).toBeVisible()
      // Someone who is not in the public channel joins it to write; the owner is in it.
      const join = page.getByRole('button', { name: 'Join', exact: true })
      if (owner) {
        await expect(join).toHaveCount(0)
      } else {
        await expect(join).toBeInViewport()
        await join.click()
      }

      // Typing and sending: the box and its Send button are in the window, the message appears, the box empties.
      const text = `e2e-pfi090 reply ${person.who} ${size.name} ${randomUUID().slice(0, 6)}`
      const composer = page.getByRole('textbox', { name: /message/i }).first()
      await expect(composer).toBeInViewport()
      await composer.click()
      await page.keyboard.type(text)
      const send = page.getByRole('button', { name: 'Send' })
      await expect(send).toBeInViewport()
      await send.click()
      await expect(page.getByRole('article').filter({ hasText: text })).toBeVisible()
      await expect(composer).toHaveText('')
      await noSidewaysPage(page, 'Channel after sending')
    })
  }
}

/**
 * The before/after numbers of docs/design/responsive-report-pfi090.md: how Home lays out its sections and how wide a line of
 * chat runs, at each size and on a QHD screen. Home's sections take as many columns as the room holds, none narrower than a
 * card's 22rem unless there is one column and none so wide that another would fit; a line of a message's text never runs wider than the
 * reading measure (--measure-chat, 56rem). Both fail on the rules before 592265e (two fixed columns, lines the column's width).
 */
test('Home sections and the chat line width at each size (owner)', async ({ page }, info) => {
  const { conversationId } = runs.get(runKey(SIZES[0].name, emails[0])) as Run
  await logIn(page, emails[0])
  const rows = []
  for (const size of [...SIZES, { name: 'qhd 2560×1440', width: 2560, height: 1440 }]) {
    await page.setViewportSize({ width: size.width, height: size.height })
    await page.goto(`/w/${workspaceId}`)
    await expect(page.locator('.home-columns > .home-section').first()).toBeVisible()
    const home = await page.evaluate(() => {
      const sections = [...document.querySelectorAll('.home-columns > .home-section')].map((section) => section.getBoundingClientRect())
      const grid = document.querySelector('.home-columns')?.getBoundingClientRect()
      return { sections: sections.length, columns: new Set(sections.map((box) => Math.round(box.left))).size, narrowest: Math.round(Math.min(...sections.map((box) => box.width))), widest: Math.round(Math.max(...sections.map((box) => box.width))), room: Math.round(grid?.width ?? 0) }
    })
    await page.goto(`/w/${workspaceId}/c/${conversationId}`)
    await expect(page.getByRole('article').first()).toBeVisible()
    const chat = await page.evaluate(() => {
      const column = document.querySelector('.conversation > .column:not(.thread-column)') ?? document.querySelector('.mobile-main')
      const article = document.querySelector('.scroller article')
      const composer = document.querySelector('.composer')
      return {
        column: Math.round(column?.getBoundingClientRect().width ?? 0),
        message: Math.round(article?.getBoundingClientRect().width ?? 0),
        line: Math.round(Math.max(0, ...[...document.querySelectorAll('.scroller article .message-text p')].map((p) => p.getBoundingClientRect().width))),
        composer: Math.round(composer?.getBoundingClientRect().width ?? 0),
        measure: Math.round(parseFloat(getComputedStyle(document.documentElement).fontSize) * 56),
      }
    })
    rows.push({ size: size.name, home, chat })
  }
  writeFileSync(process.env.E2E_INVENTORY_OUT ? `${process.env.E2E_INVENTORY_OUT}/pfi090-measures.json` : info.outputPath('pfi090-measures.json'), JSON.stringify(rows, null, 1))
  for (const row of rows) {
    if (row.home.columns > 1) expect(row.home.narrowest, `${row.size}: a Home card narrower than 22rem beside another`).toBeGreaterThanOrEqual(352)
    // While sections wrap onto another row, no card is wide enough to make room for one more column (2 × 22rem + the gap).
    if (row.home.columns < row.home.sections) expect(row.home.widest, `${row.size}: Home leaves room for another column unused`).toBeLessThan(720)
    expect(row.chat.line, `${row.size}: a line of text wider than the reading measure`).toBeLessThanOrEqual(row.chat.measure + 1)
  }
})
