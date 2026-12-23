import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

// PFI-118: length guidance of the short Markdown fields, automation examples in the screen's language and the Project's
// context, and the overflow cue of code blocks.

const HEADERS = { 'x-penfii-client': '1' }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// The narrow widths and 200% zoom: a 1280 × 720 window at 200 % is 640 × 360 CSS px at two device pixels (as in pfi088).
const SIZES = [
  { name: '390', viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 },
  { name: '320', viewport: { width: 320, height: 640 }, deviceScaleFactor: 1 },
  { name: '200% zoom', viewport: { width: 640, height: 360 }, deviceScaleFactor: 2 },
]

/**
 * A rule read carries `recentProblems.since`, the start of the "last 7 days" window: it is the time of the read minus seven days, so
 * two reads never agree on it (PFI-128). The rest of the read model (count, latest run, last result) must stay as it was. This returns the
 * read without that one time, and the time itself, so a test can still check it did not go backwards.
 */
function withoutWindowStart(rule: Record<string, unknown>): { rest: Record<string, unknown>; since: number } {
  const copy = JSON.parse(JSON.stringify(rule)) as Record<string, unknown>
  const holders: Array<Record<string, unknown>> = []
  const visit = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') {
      const object = value as Record<string, unknown>
      const problems = object.recentProblems as Record<string, unknown> | undefined
      if (problems && typeof problems === 'object') holders.push(problems)
      Object.values(object).forEach(visit)
    }
  }
  visit(copy)
  expect(holders, 'the rule read carries its recent problems once').toHaveLength(1)
  const since = Date.parse(String(holders[0].since))
  expect(Number.isNaN(since), 'the window start is a time').toBe(false)
  delete holders[0].since
  return { rest: copy, since }
}

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

test('a run writes what the examples show: ids for the status, the assignee and the actor, a path for the address', async ({ request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const me = await owner.me()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `QA examples ${tag}`)
  // Plain text is stored as Markdown with its punctuation escaped, so the values are fenced by words, not brackets.
  const text = 'S= {{ticket.status}} ;A= {{ticket.assignee}} ;AN= {{ticket.assigneeName}} ;I= {{actor.id}} ;N= {{actor.name}} ;U= {{ticket.url}} ;K= {{ticket.key}} ;P= {{ticket.priority}} ;D= {{ticket.dueOn}} ;SN= {{ticket.statusName|default:"none"}} ;T= {{today}} ;END'
  const definition = {
    schema: 1,
    trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' },
    branchMode: 'IF_ELSE',
    branches: [{ name: '', actions: [{ kind: 'comment', params: { text, format: 'plain' } }] }],
    scope: { projectIds: [project.id], channelIds: [], disclosureChannelIds: [] },
    settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
  }
  const rule = await call<{ id: string }>(request, 'POST', '/v1/automation/rules', { workspaceId, scopeKind: 'PROJECT', projectId: project.id, name: `QA examples rule ${tag}`, definition })
  const cleanup: Array<[string, string]> = [[`/v1/automation/rules/${rule.id}`, 'DELETE']]
  try {
    const check = await call<{ valid: boolean; scopeHash: string }>(request, 'POST', `/v1/automation/rules/${rule.id}/validate`, {})
    expect(check.valid).toBe(true)
    await call(request, 'POST', `/v1/automation/rules/${rule.id}/activate`, { confirmScopeHash: check.scopeHash })
    const ticket = await call<{ id: string; key: string; revisionNo: number }>(request, 'POST', `/v1/projects/${project.id}/tickets`, {
      title: `${tag} example run`, hierarchyKind: 'TASK', assigneeId: me.id, priority: 'HIGH', dueOn: '2026-12-31',
    })
    cleanup.unshift([`/v1/tickets/${ticket.id}/commands/trash`, 'POST'])
    const board = await owner.board(project.id)
    const target = board.columns[1]!.stateId
    await owner.moveTicket(ticket.id, target, ticket.revisionNo)
    let written = ''
    await expect.poll(async () => {
      written = JSON.stringify(await call(request, 'GET', `/v1/tickets/${ticket.id}/comments`))
      return written.includes(';END')
    }, { message: 'the rule ran and wrote its comment', timeout: 30_000 }).toBe(true)
    const value = (name: string) => new RegExp(`(?:^|;|")${name}= (.*?) ;`).exec(written)?.[1]
    expect(value('S'), 'ticket.status is the status id').toBe(target)
    expect(value('S')).toMatch(UUID)
    expect(value('A'), 'ticket.assignee is the assignee id').toBe(me.id)
    expect(value('AN'), 'ticket.assigneeName is the name').toBe(me.displayName)
    expect(value('I'), 'actor.id is an id').toBe(me.id)
    expect(value('N'), 'actor.name is the name').toBe(me.displayName)
    expect(value('U'), 'ticket.url is a path').toBe(`/t/${ticket.key}`)
    expect(value('K')).toBe(ticket.key)
    expect(value('P'), 'the priority as stored').toBe('HIGH')
    expect(value('D')).toBe('2026-12-31')
    expect(value('SN'), 'ticket.statusName is the name of the status (PFI-258)').toBe(board.columns[1]!.name)
    expect(value('T')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  } finally {
    for (const [path, method] of cleanup) await request.fetch(path, { method, headers: HEADERS })
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// 1. Length guidance
// ---------------------------------------------------------------------------------------------------------------------

/** Exactly `n` Unicode scalars of `unit` repeated, never starting or ending with white space (which the server trims). */
function exact(unit: string, n: number): string {
  const scalars = [...unit.repeat(Math.ceil(n / [...unit].length) + 1)].slice(0, n)
  if (/\s/u.test(scalars[0]!)) scalars[0] = 'x'
  if (/\s/u.test(scalars[n - 1]!)) scalars[n - 1] = 'x'
  return scalars.join('')
}

/** What a person can type or paste, each kind counted by the server as so many scalars per unit. */
const KINDS: Array<[string, string]> = [
  ['Korean', '가나다'],
  ['emoji', '👍'],
  ['emoji with a skin tone', '👍🏽'],
  ['a ZWJ family', '👨‍👩‍👧‍👦'],
  ['combining marks', 'é'],
  ['Markdown symbols', '**굵게** _x_ `c` > # '],
  ['line breaks', 'a\n'],
]

/** The same text with what the server trims around it: spaces, a line break, U+0085 and U+3000. */
const wrapped = (text: string) => ` \u0085\n${text}　 `

test('the server refuses exactly what the count marks over, for every kind of character (API)', async ({ request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `QA count ${tag}`)
  const sprint = await owner.createSprint(project.id, `Sprint ${tag}`, '2026-12-14', '2026-12-25')
  const milestone = await owner.createMilestone(project.id, `Launch ${tag}`)
  const channel = await owner.createChannel(workspaceId, `e2e-count-${tag}`)
  let sprintVersion = sprint.version
  let milestoneVersion = milestone.version
  const status = async (method: string, path: string, data: unknown) => (await request.fetch(path, { method, headers: { ...HEADERS, 'idempotency-key': randomUUID() }, data })).status()
  const fields: Array<{ name: string; max: number; write: (text: string) => Promise<number> }> = [
    { name: 'Sprint goal', max: 500, write: async (goal) => {
      const code = await status('PATCH', `/v1/sprints/${sprint.id}`, { expectedVersion: sprintVersion, goal })
      if (code === 200) sprintVersion += 1
      return code
    } },
    { name: 'Milestone description', max: 500, write: async (description) => {
      const code = await status('PATCH', `/v1/milestones/${milestone.id}`, { expectedVersion: milestoneVersion, description })
      if (code === 200) milestoneVersion += 1
      return code
    } },
    { name: 'channel description', max: 2000, write: (description) => status('PATCH', `/v1/channels/${channel.id}`, { description }) },
  ]
  for (const field of fields) {
    for (const [kind, unit] of KINDS) {
      expect(await field.write(exact(unit, field.max)), `${field.name}: ${kind} at the limit is valid`).toBe(200)
      expect(await field.write(exact(unit, field.max + 1)), `${field.name}: ${kind} one over is refused`).toBe(400)
    }
    expect(await field.write(wrapped(exact('가', field.max))), `${field.name}: what is trimmed is not counted`).toBe(200)
    expect(await field.write(`﻿${exact('가', field.max - 1)}﻿`), `${field.name}: U+FEFF is not trimmed, so it counts`).toBe(400)
  }
})

const editorIn = (scope: Page | Locator) => scope.locator('.short-markdown-field textarea.md-textarea')
const countIn = (scope: Page | Locator) => scope.locator('.short-count')

async function noPageOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  expect(overflow, 'the page does not scroll sideways').toBeLessThanOrEqual(0)
}

/** The contrast of an element's text on the first opaque background behind it. */
function contrastOf(locator: Locator) {
  return locator.evaluate((element) => {
    const parse = (value: string) => (value.match(/[\d.]+/g) ?? ['0', '0', '0', '0']).map(Number)
    let node: Element | null = element
    let back = [255, 255, 255]
    while (node) {
      const [r, g, b, a = 1] = parse(getComputedStyle(node).backgroundColor)
      if (a > 0.99) { back = [r!, g!, b!]; break }
      node = node.parentElement
    }
    const [r, g, b] = parse(getComputedStyle(element).color)
    const lum = ([x, y, z]: number[]) => {
      const c = [x!, y!, z!].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 })
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
    }
    const [l1, l2] = [lum([r!, g!, b!]), lum(back)].sort((p, q) => q - p)
    return { ratio: (l1! + 0.05) / (l2! + 0.05), color: getComputedStyle(element).color }
  })
}

/** Every sentence the count's status said, in order (an emptied status is not a sentence). */
async function listen(page: Page) {
  await page.evaluate(() => {
    const said: string[] = []
    ;(window as unknown as { __said: string[] }).__said = said
    const watch = () => {
      for (const node of document.querySelectorAll('[data-short-count-news]')) {
        if ((node as HTMLElement).dataset.watched) continue
        ;(node as HTMLElement).dataset.watched = '1'
        new MutationObserver(() => { const text = node.textContent ?? ''; if (text) said.push(text) }).observe(node, { childList: true, characterData: true, subtree: true })
      }
    }
    watch()
    new MutationObserver(watch).observe(document.body, { childList: true, subtree: true })
  })
  return () => page.evaluate(() => [...(window as unknown as { __said: string[] }).__said])
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test.describe(() => {
      test.use({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor })
      test(`at ${size.name} in ${theme}: the Sprint goal counts while writing, says near, over and back in words, and announces each once`, async ({ page, request }) => {
        await page.emulateMedia({ colorScheme: theme })
        const owner = await apiAs(request, accountA.email)
        const workspaceId = await owner.workspaceId()
        const tag = randomUUID().slice(0, 6)
        const project = await owner.createProject(workspaceId, `QA count ui ${tag}`)
        await owner.createSprint(project.id, `Sprint ${tag}`, '2026-12-14', '2026-12-25')
        await logIn(page, accountA.email)
        await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
        if (theme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
        await expect(page.getByText('No goal yet.')).toBeVisible()
        await expect(countIn(page), 'no count in the reading view').toHaveCount(0)
        await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
        const box = editorIn(page)
        const count = countIn(page)
        const said = await listen(page)
        await expect(count).toHaveText('0 of 500 characters')
        await expect(box).toHaveAttribute('aria-describedby', (await count.getAttribute('id'))!)
        const normal = await contrastOf(count)
        expect(normal.ratio, `normal count contrast in ${theme}`).toBeGreaterThanOrEqual(4.5)

        await box.fill(exact('가', 449))
        await expect(count).toHaveText('449 of 500 characters')
        await box.press('End')
        await box.pressSequentially('나다')
        await expect(count).toHaveText('451 of 500 characters · 49 left')
        await expect(count).toHaveAttribute('data-state', 'near')
        await expect.poll(said, 'near is said once, after the pause').toEqual(['Near the character limit: 49 left.'])
        const near = await contrastOf(count)
        expect(near.color, 'near is marked').not.toBe(normal.color)
        expect(near.ratio, `near count contrast in ${theme}`).toBeGreaterThanOrEqual(4.5)

        await box.fill(exact('👨‍👩‍👧‍👦', 500))
        await expect(count).toHaveText('500 of 500 characters · 0 left')
        await expect(box).not.toHaveAttribute('aria-invalid', 'true')
        await expect(page.getByRole('button', { name: 'Save', exact: true }), 'exactly the limit can be saved').toBeEnabled()

        await box.press('End')
        await box.pressSequentially('!!')
        await expect(count).toHaveText('502 of 500 characters · 2 over the limit, so it cannot be saved. Shorten it by 2.')
        await expect(box).toHaveAttribute('aria-invalid', 'true')
        await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
        await expect.poll(said).toEqual(['Near the character limit: 49 left.', 'Over the character limit by 2. Shorten the text to save it.'])
        const over = await contrastOf(count)
        expect(over.color, 'over is marked differently from near').not.toBe(near.color)
        expect(over.ratio, `over count contrast in ${theme}`).toBeGreaterThanOrEqual(4.5)
        await noPageOverflow(page)
        const fits = await count.evaluate((element) => element.getBoundingClientRect().right <= document.documentElement.clientWidth)
        expect(fits, 'the count wraps inside the window').toBe(true)

        await box.press('Backspace')
        await box.press('Backspace')
        await box.press('Backspace')
        await expect(count).toHaveAttribute('data-state', 'near')
        await expect(box).not.toHaveAttribute('aria-invalid', 'true')
        await expect.poll(said, 'back within the limit is said once; near is not said again').toEqual([
          'Near the character limit: 49 left.',
          'Over the character limit by 2. Shorten the text to save it.',
          'Back within the character limit.',
        ])
        // Saving is pfi106-short-markdown's; here the Save button only has to follow the count. (A save on this screen
        // meets a race of its own, reported with PFI-118: the Project socket's invalidation cancels the save's reads.)
        await expect(page.getByRole('button', { name: 'Save', exact: true }), 'Save is back once within the limit').toBeEnabled()
      })
    })
  }
}

test('a paste over the limit is kept whole and Undo takes it back; a channel description is never cut at creation', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `QA paste ${tag}`)
  await owner.createSprint(project.id, `Sprint ${tag}`, '2026-12-14', '2026-12-25')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
  await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
  const box = editorIn(page)
  await box.fill('Before ')
  // A caret move ends the typing step: WebKit adds text inserted where typing stopped to the same undo step until the
  // selection moves, so without it Undo would take back the typed words too.
  await box.press('Home')
  await box.press('End')
  const pasted = exact('가😀', 600)
  // insertText is what a paste or an input method's commit does to the text: one insertion at the caret.
  await page.keyboard.insertText(pasted)
  await expect(box).toHaveValue(`Before ${pasted}`)
  await expect(countIn(page)).toContainText('607 of 500 characters')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z')
  await expect(box, 'Undo takes back the paste as one step').toHaveValue('Before ')
  await expect(countIn(page), 'the trailing space is trimmed, as the server trims it').toHaveText('6 of 500 characters')
})

test('Korean composed by an input method near the limit is never cut and the count follows it', async ({ page, request, browserName }) => {
  test.skip(browserName !== 'chromium', 'Input.imeSetComposition is a Chromium DevTools command')
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `QA ime ${tag}`)
  await owner.createSprint(project.id, `Sprint ${tag}`, '2026-12-14', '2026-12-25')
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/projects/${project.id}/planning`)
  await page.getByRole('button', { name: 'Edit goal', exact: true }).click()
  const box = editorIn(page)
  const start = exact('가', 498)
  await box.fill(start)
  await box.press('End')
  const cdp = await page.context().newCDPSession(page)
  for (const syllable of ['ㅎ', '하', '한']) await cdp.send('Input.imeSetComposition', { text: syllable, selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '한' })
  for (const syllable of ['ㄱ', '그', '글']) await cdp.send('Input.imeSetComposition', { text: syllable, selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '글' })
  for (const syllable of ['ㅇ', '이']) await cdp.send('Input.imeSetComposition', { text: syllable, selectionStart: 1, selectionEnd: 1 })
  await cdp.send('Input.insertText', { text: '이' })
  await expect(box, 'nothing is cut past the limit').toHaveValue(`${start}한글이`)
  await expect(countIn(page)).toHaveText('501 of 500 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
  await cdp.detach()
})

test('the channel create dialog counts its description as the server does and never cuts a paste', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  await logIn(page, accountA.email)
  await page.goto(`/w/${workspaceId}/chat`)
  await page.getByRole('button', { name: 'Add a channel or section' }).click()
  await page.getByRole('menuitem', { name: 'New channel' }).click()
  const dialog = page.getByRole('dialog', { name: 'New channel' })
  await dialog.getByLabel('Channel name').fill(`e2e-desc-${randomUUID().slice(0, 6)}`)
  const box = editorIn(dialog)
  await box.click()
  const pasted = exact('👍', 2001)
  await page.keyboard.insertText(pasted)
  await expect(box).toHaveValue(pasted)
  await expect(countIn(dialog)).toHaveText('2001 of 2000 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
  await box.press('Backspace')
  await expect(countIn(dialog)).toHaveText('2000 of 2000 characters · 0 left')
})

// ---------------------------------------------------------------------------------------------------------------------
// 2. Automation examples
// ---------------------------------------------------------------------------------------------------------------------

async function ruleWith(request: APIRequestContext, workspaceId: string, projectIds: string[], text: string, name: string) {
  const definition = {
    schema: 1,
    trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' },
    branchMode: 'IF_ELSE',
    branches: [{ name: '', actions: [{ kind: 'comment', params: { text, format: 'markdown' } }] }],
    scope: { projectIds, channelIds: [], disclosureChannelIds: [] },
    settings: { allowChain: false, maxDepth: 3, failureNotify: 'OWNER', timeZone: null },
  }
  const body = projectIds.length === 1
    ? { workspaceId, scopeKind: 'PROJECT', projectId: projectIds[0], name, definition }
    : { workspaceId, scopeKind: 'WORKSPACE', name, definition }
  return call<{ id: string }>(request, 'POST', '/v1/automation/rules', body)
}

for (const size of SIZES) {
  test.describe(() => {
    test.use({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor })
    test(`at ${size.name}: the examples follow the screen language and the rule's one Project, and change nothing in the rule`, async ({ page, request }) => {
      const owner = await apiAs(request, accountA.email)
      const workspaceId = await owner.workspaceId()
      const tag = randomUUID().slice(0, 6)
      const project = await owner.createProject(workspaceId, `QA 예시 ${tag}`)
      const { ticketPrefix } = project as { ticketPrefix?: string }
      expect(ticketPrefix, 'the created Project carries its prefix').toMatch(/^[A-Z][A-Z0-9]{1,9}$/)
      const rule = await ruleWith(request, workspaceId, [project.id], 'See {{ticket.key}}: **{{ticket.title}}** by {{ticket.assignee}}', `QA examples ui ${tag}`)
      const writes: string[] = []
      page.on('request', (sent) => { if (sent.method() !== 'GET' && sent.url().includes(`/automation/rules/${rule.id}`)) writes.push(`${sent.method()} ${sent.url()}`) })
      try {
        const before = await call<Record<string, unknown>>(request, 'GET', `/v1/automation/rules/${rule.id}`)
        // Signed in first (the sign-in helper reads the English form), then the screen language is Korean.
        await logIn(page, accountA.email)
        await page.addInitScript(() => localStorage.setItem('penfii.locale', 'ko-KR'))
        await page.goto(`/w/${workspaceId}/automation/${rule.id}`)
        await page.getByRole('tab', { name: '실행 (THEN)' }).click()
        const example = page.locator('[data-example-preview]')
        await expect(example).toContainText(`${ticketPrefix}-123: 로그인 화면 문구 다듬기`)
        await expect(example.locator('strong')).toHaveText('로그인 화면 문구 다듬기')
        await expect(example.locator('[data-example-context]')).toHaveText(`예시 키는 QA 예시 ${tag} 프로젝트의 형식을 따르며, 키·제목·사람은 모두 가상입니다.`)
        await expect(example.locator('[data-example-id]')).toHaveText('{{ticket.assignee}}에는 이름이 아니라 ID가 들어갑니다. 이름은 {{ticket.assigneeName}}로 넣을 수 있습니다.')
        await noPageOverflow(page)

        await page.evaluate(() => localStorage.setItem('penfii.locale', 'en-US'))
        await page.addInitScript(() => localStorage.setItem('penfii.locale', 'en-US'))
        await page.reload()
        await page.getByRole('tab', { name: 'Then' }).click()
        await expect(example).toContainText(`${ticketPrefix}-123: Polish the sign-in page wording`)
        await expect(example.locator('[data-example-context]')).toHaveText(`Example keys follow the QA 예시 ${tag} Project; keys, titles and people are made up.`)
        await noPageOverflow(page)

        const after = await call<Record<string, unknown>>(request, 'GET', `/v1/automation/rules/${rule.id}`)
        const was = withoutWindowStart(before)
        const now = withoutWindowStart(after)
        expect(now.rest, 'the rule, its definition and its revision are as they were').toEqual(was.rest)
        expect(now.since, 'the window of recent problems moved forward, not back').toBeGreaterThanOrEqual(was.since)
        expect(writes, 'nothing was written to the rule').toEqual([])
        const runs = await call<{ runs: unknown[] }>(request, 'GET', `/v1/automation/rules/${rule.id}/runs?limit=10`)
        expect(runs.runs, 'nothing ran').toEqual([])
      } finally {
        await request.fetch(`/v1/automation/rules/${rule.id}`, { method: 'DELETE', headers: HEADERS })
      }
    })
  })
}

test('a rule over several Projects shows the neutral examples', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const one = await owner.createProject(workspaceId, `QA examples one ${tag}`)
  const two = await owner.createProject(workspaceId, `QA examples two ${tag}`)
  const rule = await ruleWith(request, workspaceId, [one.id, two.id], 'See {{ticket.key}}', `QA examples neutral ${tag}`)
  try {
    await logIn(page, accountA.email)
    await page.goto(`/w/${workspaceId}/automation/${rule.id}`)
    await page.getByRole('tab', { name: 'Then' }).click()
    const example = page.locator('[data-example-preview]')
    await expect(example).toContainText('See ABC-123')
    await expect(example.locator('[data-example-context]')).toHaveText('Keys, titles and people in the examples are made up.')
    await expect(example).not.toContainText(tag)
  } finally {
    await request.fetch(`/v1/automation/rules/${rule.id}`, { method: 'DELETE', headers: HEADERS })
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// 3. Code blocks
// ---------------------------------------------------------------------------------------------------------------------

const SHORT = 'x = 1'
const WIDE = [`const line = '${'wide code '.repeat(30)}'`, 'a', 'b', 'c', 'd'].join('\n')
const TALL = Array.from({ length: 40 }, (_, index) => `l${String(index)}`).join('\n')
const BODY = ['Short:', '```', SHORT, '```', 'Wide:', '```ts', WIDE, '```', 'Tall:', '```', TALL, '```'].join('\n')

/** A strip of pixels inside a block, `x`/`y` from its left/top (negative: from its right/bottom). */
// The largest difference of one colour channel between two strips, decoded in the page (the e2e package has no image
// library). At a fractional scroll end (Firefox at two device pixels) the covered edge blends a channel by one step.
// A covered edge is plain padding: at most one or two steps of blending (measured 0, and 1 in Firefox dark at two device
// pixels). A side with more to scroll is shadowed: measured 14 to 30 steps in the three engines, Light and Dark.
const COVERED = 2
const SHADOW = 10
async function distance(page: Page, a: Buffer, b: Buffer) {
  return page.evaluate(async ([first, second]) => {
    const read = async (base64: string) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], { type: 'image/png' }))
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')!
      context.drawImage(bitmap, 0, 0)
      return context.getImageData(0, 0, bitmap.width, bitmap.height).data
    }
    const [one, two] = [await read(first), await read(second)]
    let most = 0
    for (let index = 0; index < one.length; index++) if (index % 4 !== 3) most = Math.max(most, Math.abs(one[index] - two[index]))
    return most
  }, [a.toString('base64'), b.toString('base64')] as const)
}

async function strip(page: Page, block: Locator, x: number, y: number, width = 6, height = 4) {
  // In the middle of the window: nothing fixed (the composer at the bottom, the header) covers the strip.
  await block.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'nearest' }))
  const box = (await block.boundingBox())!
  const left = x >= 0 ? box.x + x : box.x + box.width + x - width
  const top = y >= 0 ? box.y + y : box.y + box.height + y - height
  return page.screenshot({ clip: { x: left, y: top, width, height }, animations: 'disabled', caret: 'hide' })
}

for (const theme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test.describe(() => {
      test.use({ viewport: size.viewport, deviceScaleFactor: size.deviceScaleFactor })
      test(`at ${size.name} in ${theme}: a code block shows the overflow cue only where it scrolls, keeps one focusable region and its source`, async ({ page, request }) => {
        await page.emulateMedia({ colorScheme: theme })
        const owner = await apiAs(request, accountA.email)
        const workspaceId = await owner.workspaceId()
        const channel = await owner.createChannel(workspaceId, `e2e-code-${randomUUID().slice(0, 6)}`)
        await call(request, 'POST', `/v1/conversations/${channel.conversationId}/messages`, { bodyMd: BODY })
        await logIn(page, accountA.email)
        await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
        if (theme === 'dark') await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
        const blocks = page.locator('.code-block-content')
        await expect(blocks).toHaveCount(3)
        const [short, wide, tall] = [blocks.nth(0), blocks.nth(1), blocks.nth(2)]
        await expect(wide.locator('span[style]').first()).toBeAttached()
        await wide.scrollIntoViewIfNeeded()

        // Source, whitespace and line breaks as written.
        expect(await short.locator('code').textContent()).toBe(SHORT)
        expect(await wide.locator('code').textContent()).toBe(WIDE)
        expect(await tall.locator('code').textContent()).toBe(TALL)

        // Only a block that scrolls is a named region the keyboard reaches; nothing inside it scrolls or takes focus.
        await expect(short).not.toHaveAttribute('role', 'region')
        for (const block of [wide, tall]) {
          await expect(block).toHaveAttribute('role', 'region')
          await expect(block).toHaveAttribute('tabindex', '0')
          await expect(block).toHaveAttribute('aria-label', 'Code')
          const nested = await block.evaluate((element) => [...element.querySelectorAll('*')].filter((inner) => /auto|scroll/.test(getComputedStyle(inner).overflow) || inner.hasAttribute('tabindex')).length)
          expect(nested, 'no nested scroll or focus inside the region').toBe(0)
        }
        await expect(page.getByRole('region', { name: 'Code' })).toHaveCount(2)

        // The cue: a covered edge looks like plain padding; a side with more to scroll has a shadow.
        const plain = await strip(page, short, 2, 4)
        expect(await distance(page, await strip(page, wide, 2, 40), plain), 'wide at the start: no shadow on the left').toBeLessThanOrEqual(COVERED)
        expect(await distance(page, await strip(page, wide, -2, 40), plain), 'wide at the start: a shadow on the right').toBeGreaterThanOrEqual(SHADOW)
        await wide.evaluate((element) => { element.scrollLeft = element.scrollWidth })
        expect(await distance(page, await strip(page, wide, 2, 40), plain), 'wide at the end: a shadow on the left').toBeGreaterThanOrEqual(SHADOW)
        expect(await distance(page, await strip(page, wide, -2, 40), plain), 'wide at the end: no shadow on the right').toBeLessThanOrEqual(COVERED)

        await tall.scrollIntoViewIfNeeded()
        const middle = Math.round(((await tall.boundingBox())!.width) / 2)
        expect(await distance(page, await strip(page, tall, middle, 1), plain), 'tall at the top: no shadow at the top').toBeLessThanOrEqual(COVERED)
        expect(await distance(page, await strip(page, tall, middle, -2), plain), 'tall at the top: a shadow at the bottom').toBeGreaterThanOrEqual(SHADOW)
        await tall.evaluate((element) => { element.scrollTop = element.scrollHeight })
        expect(await distance(page, await strip(page, tall, middle, 1), plain), 'tall at the end: a shadow at the top').toBeGreaterThanOrEqual(SHADOW)
        expect(await distance(page, await strip(page, tall, middle, -2), plain), 'tall at the end: no shadow at the bottom').toBeLessThanOrEqual(COVERED)

        // The keyboard: from the block's copy button, Tab reaches the scroll body; the ring is on it and arrows scroll it.
        await wide.evaluate((element) => { element.scrollLeft = 0 })
        const copy = page.locator('.code-block').nth(1).getByRole('button', { name: 'Copy' })
        await copy.focus()
        await page.keyboard.press('Tab')
        await expect(wide).toBeFocused()
        const ring = await wide.evaluate((element) => ({ style: getComputedStyle(element).outlineStyle, width: getComputedStyle(element).outlineWidth }))
        expect(ring.style).toBe('solid')
        expect(ring.width).toBe('2px')
        await page.keyboard.press('ArrowRight')
        await expect.poll(() => wide.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
        await expect(copy, 'the copy button is kept').toHaveAttribute('aria-live', 'polite')

        // Nothing is cut at this width: the blocks stay inside the window and the page does not scroll sideways.
        for (const block of [short, wide, tall]) {
          const inside = await block.evaluate((element) => { const box = element.getBoundingClientRect(); return box.left >= -0.5 && box.right <= document.documentElement.clientWidth + 0.5 })
          expect(inside).toBe(true)
        }
        await noPageOverflow(page)
      })
    })
  }
}

test('the cue is the same on every surface that shows code: a Doc and a Ticket description', async ({ page, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const tag = randomUUID().slice(0, 6)
  const doc = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/docs`, { title: `QA code ${tag}`, visibility: 'WORKSPACE', contentMd: BODY })
  const project = await owner.createProject(workspaceId, `QA code ${tag}`)
  const ticket = await owner.createTicket(project.id, `${tag} code`, BODY)
  await logIn(page, accountA.email)
  // The scrollbar's width as the page asks for it. Playwright's Firefox forces every element's computed scrollbar-width to
  // `none` (a bare page with a `thin` rule computes `none` there too), so where the browser overrides it the rule is read.
  const cue = (block: Locator) => block.evaluate((element) => {
    const probe = document.createElement('div')
    probe.style.scrollbarWidth = 'thin'
    document.body.append(probe)
    const forced = getComputedStyle(probe).scrollbarWidth !== 'thin'
    probe.remove()
    const declared = [...document.styleSheets].flatMap((sheet) => { try { return [...sheet.cssRules] } catch { return [] } })
      .filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule && element.matches(rule.selectorText))
      .map((rule) => rule.style.scrollbarWidth).filter(Boolean).at(-1)
    return { attachment: getComputedStyle(element).backgroundAttachment, scrollbar: forced ? declared : getComputedStyle(element).scrollbarWidth }
  })
  await page.goto(`/w/${workspaceId}/docs?doc=${doc.id}`)
  const inDoc = page.locator('.doc-content .code-block-content').nth(1)
  await expect(inDoc).toHaveAttribute('role', 'region')
  expect(await cue(inDoc)).toEqual({ attachment: 'local, local, local, local, scroll, scroll, scroll, scroll', scrollbar: 'thin' })
  await page.goto(`/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`)
  const inTicket = page.locator('.code-block-content').nth(1)
  await expect(inTicket).toHaveAttribute('role', 'region')
  expect(await cue(inTicket)).toEqual({ attachment: 'local, local, local, local, scroll, scroll, scroll, scroll', scrollbar: 'thin' })
})
