import { randomUUID } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import { accountA } from '../support/accounts'
import { Api, apiAs, signedInContext } from '../support/api'
import { expect, test as watchedTest } from '../support/test'

const headers = { 'x-penfii-client': '1' }

type Kind = 'projects' | 'channels'

/** A lifecycle command of a Project or channel, through the public API (the way the product's own client sends it). */
async function command(request: APIRequestContext, kind: Kind, id: string, name: 'archive' | 'unarchive' | 'trash' | 'restore-from-trash'): Promise<number> {
  const response = await request.fetch(`/v1/${kind}/${id}/commands/${name}`, { method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID() }, data: {} })
  return response.status()
}

const test = watchedTest.extend<{
  life: {
    api: Api
    workspace: string
    tag: string
    project: (suffix: string) => Promise<{ id: string; name: string }>
    channel: (suffix: string) => Promise<{ id: string; name: string; conversationId: string }>
    command: (kind: Kind, id: string, name: 'archive' | 'unarchive' | 'trash' | 'restore-from-trash') => Promise<number>
  }
}>({
  life: async ({ page }, provide) => {
    const request = page.request
    const api = await apiAs(request, accountA.email)
    const workspace = await api.workspaceId()
    const tag = `e2e-life-${randomUUID().slice(0, 8)}`
    const made: Array<{ kind: Kind; id: string }> = []
    try {
      await provide({
        api,
        workspace,
        tag,
        project: async (suffix) => {
          const name = `${tag} ${suffix}`
          const created = await api.createProject(workspace, name)
          made.push({ kind: 'projects', id: created.id })
          return { id: created.id, name }
        },
        channel: async (suffix) => {
          const name = `${tag}-${suffix}`
          const created = await api.createChannel(workspace, name)
          made.push({ kind: 'channels', id: created.id })
          return { ...created, name }
        },
        command: (kind, id, name) => command(request, kind, id, name),
      })
    } finally {
      if (page.url() !== 'about:blank') await page.goto('about:blank')
      // Nothing can be deleted through the API: what the test made goes to the trash, under names that say so (e2e-life-*).
      const failures: string[] = []
      for (const item of made) {
        const status = await command(request, item.kind, item.id, 'trash')
        if (status >= 300 && status !== 409) failures.push(`trash ${item.kind} ${item.id}: ${status}`)
      }
      await request.post('/v1/session/logout', { headers })
      expect(failures, 'test data cleanup').toEqual([])
    }
  },
})

test('A Project is archived from its settings after a confirmation, is read-only, and leaves My projects', async ({ page, life }) => {
  const project = await life.project('archive')
  await page.goto(`/w/${life.workspace}/projects/${project.id}/settings`)
  const card = page.getByRole('region', { name: 'Archive and delete' })
  await card.getByRole('button', { name: 'Archive Project' }).click()
  const dialog = page.getByRole('dialog', { name: `Archive the '${project.name}' Project?` })
  await expect(dialog).toBeVisible()
  // The confirmation changes nothing by itself: cancelling leaves the Project active.
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(page.getByRole('note', { name: 'Archived' })).toHaveCount(0)

  await card.getByRole('button', { name: 'Archive Project' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Archive Project' }).click()
  // Settings says what can and cannot still be changed; the other tabs carry the banner.
  await expect(page.getByRole('note', { name: 'Archived' })).toContainText('Unarchive it to change it.')
  await expect(card.getByRole('button', { name: 'Unarchive', exact: true })).toBeVisible()
  await page.goto(`/w/${life.workspace}/projects/${project.id}/work`)
  await expect(page.getByText('This Project is archived. It is read-only.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unarchive', exact: true })).toBeVisible()
  await expect(page.getByText('You do not have edit access in this project')).toHaveCount(0)

  // Not among the Projects a person works in; found in All projects when archived ones are asked for.
  await page.goto(`/w/${life.workspace}/projects`)
  await expect(page.getByRole('link', { name: new RegExp(project.name) })).toHaveCount(0)
  await page.goto(`/w/${life.workspace}/projects?browse=all&archived=1`)
  const row = page.getByRole('link', { name: new RegExp(project.name) })
  await expect(row).toBeVisible()
  await expect(row.getByText('Archived')).toBeVisible()
})

test('An archived Project is unarchived from its banner and takes work again', async ({ page, life }) => {
  const project = await life.project('unarchive')
  expect(await life.command('projects', project.id, 'archive')).toBeLessThan(300)
  await page.goto(`/w/${life.workspace}/projects/${project.id}/work`)
  await expect(page.getByText('This Project is archived. It is read-only.')).toBeVisible()
  await page.getByRole('button', { name: 'Unarchive', exact: true }).click()
  await expect(page.getByText('This Project is archived. It is read-only.')).toHaveCount(0)
  await page.goto(`/w/${life.workspace}/projects`)
  await expect(page.getByRole('link', { name: new RegExp(project.name) }).first()).toBeVisible()
})

test('A Project moved to the trash is restored from the trash screen, and its link says so meanwhile', async ({ page, life }) => {
  const project = await life.project('trash')
  await page.goto(`/w/${life.workspace}/projects/${project.id}/settings`)
  await page.getByRole('region', { name: 'Archive and delete' }).getByRole('button', { name: 'Move to the trash' }).click()
  await page.getByRole('dialog', { name: `Move the '${project.name}' Project to the trash?` }).getByRole('button', { name: 'Move to the trash' }).click()
  await expect(page).toHaveURL(new RegExp(`/w/${life.workspace}/projects$`))

  // The old address says it is in the trash, to the person who may restore it, and not to others.
  await page.goto(`/w/${life.workspace}/projects/${project.id}`)
  await expect(page.getByRole('heading', { name: 'This Project is in the trash' })).toBeVisible()
  await page.getByRole('button', { name: 'View trash' }).click()
  await page.getByRole('button', { name: `Restore ${project.name}` }).click()
  await expect(page.getByRole('button', { name: `Restore ${project.name}` })).toHaveCount(0)
  await page.goto(`/w/${life.workspace}/projects/${project.id}`)
  await expect(page.getByRole('heading', { name: project.name })).toBeVisible()
})

test('The trash screen finds by name and restores several at once', async ({ page, life }) => {
  const first = await life.project('bulk one')
  const second = await life.project('bulk two')
  expect(await life.command('projects', first.id, 'trash')).toBeLessThan(300)
  expect(await life.command('projects', second.id, 'trash')).toBeLessThan(300)
  await page.goto(`/w/${life.workspace}/settings/space-trash`)
  await page.getByRole('searchbox', { name: 'Search by name' }).fill(life.tag)
  await page.getByRole('checkbox', { name: `Select ${first.name}` }).check()
  await page.getByRole('checkbox', { name: `Select ${second.name}` }).check()
  await page.getByRole('group', { name: '2 selected' }).getByRole('button', { name: 'Restore' }).click()
  // Both rows left the list (the search term may still be shown by a "nothing found" line, so the rows are what is counted).
  await expect(page.getByRole('checkbox', { name: `Select ${first.name}` })).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: `Select ${second.name}` })).toHaveCount(0)
  await page.goto(`/w/${life.workspace}/projects?browse=all`)
  await expect(page.getByRole('link', { name: new RegExp(first.name) }).first()).toBeVisible()
  await expect(page.getByRole('link', { name: new RegExp(second.name) }).first()).toBeVisible()
})

test('An archived channel is read-only, listed under Archived channels, and has no new message box', async ({ page, life }) => {
  const channel = await life.channel('retro')
  expect(await life.command('channels', channel.id, 'archive')).toBeLessThan(300)
  await page.goto(`/w/${life.workspace}/c/${channel.conversationId}`)
  await expect(page.getByText('This channel is archived. Messages cannot be written.')).toBeVisible()
  await expect(page.getByRole('textbox', { name: /message/i })).toHaveCount(0)
  const group = page.getByRole('button', { name: /Archived channels/ })
  await expect(group).toHaveAttribute('aria-expanded', 'false')
  await group.click()
  await expect(page.getByRole('link', { name: new RegExp(channel.name) }).first()).toBeVisible()
  // Unarchiving puts it back among the active channels and the box returns.
  await page.getByRole('button', { name: 'Unarchive', exact: true }).first().click()
  await expect(page.getByRole('textbox', { name: /message/i }).first()).toBeVisible()
})

test('Search leaves archived Projects out unless asked, and marks what it finds there', async ({ page, life }) => {
  const project = await life.project('search')
  const ticket = await life.api.createTicket(project.id, `${life.tag} findable`)
  expect(ticket.id).toBeTruthy()
  expect(await life.command('projects', project.id, 'archive')).toBeLessThan(300)
  const query = encodeURIComponent(`${life.tag} findable`)
  const hit = page.getByRole('link', { name: new RegExp(`${life.tag} findable`) })
  // The index catches up with the new Ticket within a few seconds: wait for it where it is asked for.
  await expect.poll(async () => {
    await page.goto(`/w/${life.workspace}/search?q=${query}&archived=1`)
    await hit.first().waitFor({ timeout: 8_000 }).catch(() => undefined)
    return hit.count()
  }, { timeout: 45_000 }).toBeGreaterThan(0)
  await expect(page.getByLabel('Include archived Projects and channels')).toBeChecked()
  await expect(hit.getByText('Archived')).toBeVisible()
  // Without the choice the archived Project's Ticket is not among the results.
  // The address changes in a transition, so the box is judged after the click, not by the click itself.
  await page.getByLabel('Include archived Projects and channels').click()
  await expect(page.getByLabel('Include archived Projects and channels')).not.toBeChecked()
  await expect(page).not.toHaveURL(/archived=1/)
  await expect(page.getByRole('heading', { name: 'No results.' })).toBeVisible()
  await expect(hit).toHaveCount(0)
})

test('A person who is not in a Project is told whom to ask, and the message to them is only prefilled', async ({ browser, life }) => {
  const project = await life.project('guide')
  const person = await life.api.newPerson(life.workspace, 'asker')
  const { context, page } = await signedInContext(browser, person.email, () => undefined)
  try {
    await page.goto(`/w/${life.workspace}/projects/${project.id}`)
    await expect(page.getByRole('heading', { name: 'You are not part of this project.' })).toBeVisible()
    // The Project has a contactable admin (its creator), so the guide names the Project's admins; the Workspace's admins
    // stand in only when it has none (PFI-171).
    await expect(page.getByRole('heading', { name: 'Project admins' })).toBeVisible()
    await page.getByRole('button', { name: /Send a message to / }).first().click()
    await expect(page).toHaveURL(new RegExp(`/w/${life.workspace}/c/[0-9a-f-]+`))
    const box = page.getByRole('textbox', { name: /message/i }).first()
    await expect(box).toContainText('I would like to ask how to join')
    // Nothing was sent: the text is in the box for the person to read and send.
    const conversationId = /\/c\/([0-9a-f-]+)/.exec(page.url())?.[1] ?? ''
    const own = await apiAs(context.request, person.email)
    const sent = (await own.messages(conversationId)).items ?? []
    expect(sent).toHaveLength(0)
  } finally {
    await context.close()
  }
})

test('All projects names the admins on the row of a Project the person is not in', async ({ browser, life }) => {
  const project = await life.project('contacts')
  const admin = await life.api.me()
  const person = await life.api.newPerson(life.workspace, 'contact-asker')
  const { context, page } = await signedInContext(browser, person.email, () => undefined)
  try {
    await page.goto(`/w/${life.workspace}/projects?browse=all`)
    const row = page.getByRole('listitem').filter({ hasText: project.name })
    await expect(row).toContainText('Join needed')
    await expect(row.getByRole('list', { name: 'Admins' }).getByRole('listitem')).toContainText([admin.displayName])
  } finally {
    await context.close()
  }
})

// A write from a screen that was opened before the Project was archived (nothing in the page has heard of it yet) is
// refused by the server; the reason comes in the person's language, and what was typed stays in the box.
for (const language of [
  { locale: 'en-US', title: 'Title', reason: /The Project is archived, so this was not saved/ },
  { locale: 'ko-KR', title: '제목', reason: /프로젝트가 보관되어 저장하지 못했습니다/ },
] as const) {
  test(`A ticket title written after the Project was archived says why in ${language.locale} and keeps the text`, async ({ page, life, expectProblem, allowProblem }) => {
    expectProblem(/^409 PATCH .*\/v1\/tickets\//)
    // Chromium and WebKit also log the failed request on the console; Firefox does not.
    allowProblem(/Failed to load resource: the server responded with a status of 409/)
    await page.addInitScript((locale) => {
      if (location.protocol.startsWith('http')) localStorage.setItem('penfii.locale', locale)
    }, language.locale)
    const project = await life.project('stale write')
    const ticket = await life.api.createTicket(project.id, `${life.tag} stale`)
    // The order is controlled, not timed: the page is complete and editable when the write is sent, and the Project is archived
    // inside that request, just before it reaches the server. From then on the page is given the answers it read before (the
    // server now says canEdit=false for an archived Project, which would make the title read-only and end this scenario).
    const before = new Map<string, { status: number; contentType: string; body: Buffer }>()
    let archived = false
    await page.route(/\/v1\/(workspaces\/[^/]+\/space|projects\/[^/]+\/board)(\?.*)?$/, async (route) => {
      const kept = before.get(new URL(route.request().url()).pathname)
      if (archived && kept) return route.fulfill(kept)
      return route.continue()
    })
    await page.route(/\/v1\/tickets\/[^/]+$/, async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue()
      for (const path of [`/v1/workspaces/${life.workspace}/space`, `/v1/projects/${project.id}/board`]) {
        const answer = await page.request.get(path)
        before.set(path, { status: answer.status(), contentType: answer.headers()['content-type'] ?? 'application/json', body: await answer.body() })
      }
      archived = true
      expect(await life.command('projects', project.id, 'archive')).toBeLessThan(300)
      return route.continue()
    })
    await page.goto(`/w/${life.workspace}/projects/${project.id}?panel=ticket:${ticket.id}`)
    const box = page.getByRole('textbox', { name: language.title })
    await expect(box).toBeVisible()
    const typed = `${life.tag} renamed`
    await box.fill(typed)
    await box.press('Enter')
    await expect(page.getByText(language.reason).first()).toBeVisible()
    await expect(box).toHaveValue(typed)
  })
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('the trash is a list of cards that fit the screen, and restores', async ({ page, life }) => {
    const project = await life.project('phone trash')
    expect(await life.command('projects', project.id, 'trash')).toBeLessThan(300)
    await page.goto(`/w/${life.workspace}/settings/space-trash`)
    await expect(page.getByRole('heading', { name: 'Archive and trash' }).first()).toBeVisible()
    const restore = page.getByRole('button', { name: `Restore ${project.name}` })
    await expect(restore).toBeVisible()
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(0)
    await restore.click()
    await expect(restore).toHaveCount(0)
  })

  test('All projects: a row of a Project the person is not in opens the guide as a sheet that fits the screen', async ({ browser, life }) => {
    const project = await life.project('phone guide')
    const person = await life.api.newPerson(life.workspace, 'phone-asker')
    const { context, page } = await signedInContext(browser, person.email, () => undefined)
    try {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(`/w/${life.workspace}/projects`)
      await page.getByRole('link', { name: 'All projects' }).click()
      const row = page.getByRole('listitem').filter({ hasText: project.name })
      await expect(row).toContainText('Join needed')
      await row.getByRole('button', { name: 'Ask to join' }).click()
      const guide = page.getByRole('dialog')
      await expect(guide).toBeVisible()
      await expect(guide.getByRole('heading', { name: 'Project admins' })).toBeVisible()
      const box = await guide.boundingBox()
      expect(box).not.toBeNull()
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0)
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(844)
      // The Message button is reachable and does not leave the page sideways.
      await expect(guide.getByRole('button', { name: /Send a message to / }).first()).toBeVisible()
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(overflow).toBeLessThanOrEqual(0)
      await page.keyboard.press('Escape')
      await expect(guide).toHaveCount(0)
    } finally {
      await context.close()
    }
  })

  test('the confirmation to archive is a sheet at the bottom of the screen', async ({ page, life }) => {
    const project = await life.project('phone confirm')
    await page.goto(`/w/${life.workspace}/projects/${project.id}/settings`)
    await page.getByRole('region', { name: 'Archive and delete' }).getByRole('button', { name: 'Archive Project' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toHaveAttribute('data-presentation', 'sheet')
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    expect(Math.abs((box?.y ?? 0) + (box?.height ?? 0) - 844)).toBeLessThanOrEqual(2)
    // Cancel is reachable without scrolling the page, and nothing was archived by opening it.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
  })
})
