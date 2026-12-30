import { randomUUID } from 'node:crypto'
import type { Page } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'

/*
 * PFI-277: the texts that only later screens draw are the "pages" catalog part, fetched beside the screen's code. A text
 * whose part is not in shows as its key and is reported with console.error, which `test` counts as a failure; the pattern
 * below also looks for a key on the screen itself.
 */
const KEY = /\b(account|admin|appearance|automation|batch|bulk|channel|chat|composer|conversation|directory|dm|docs|drafts|history|home|inbox|layout|life|markdown|mdEditor|message|mywork|org|palette|pins|planning|profile|projects|recent|recentSettings|saved|search|search2|settings|shell|teams|thread|timeline|transition|view|wfe|work|workflow|workspaces)\.[a-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*\b/

const PART = /\/assets\/pages\.(ko|en)-[\w-]+\.js$/

async function seed(request: Parameters<typeof apiAs>[0]) {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const name = randomUUID().slice(0, 6)
  const project = await owner.createProject(workspaceId, `e2e-parts ${name}`)
  const ticket = await owner.createTicket(project.id, 'A ticket')
  const channel = await owner.createChannel(workspaceId, `e2e-parts-${name}`)
  const doc = await owner.createDoc(workspaceId, `E2E parts ${name}`)
  const w = `/w/${workspaceId}`
  return {
    w,
    project: `${w}/projects/${project.id}`,
    screens: [
      w, `${w}/inbox`, `${w}/chat`, `${w}/c/${channel.conversationId}`, `${w}/projects`, `${w}/projects/${project.id}`,
      `${w}/projects/${project.id}/work`, `${w}/projects/${project.id}/planning`, `${w}/projects/${project.id}/settings`,
      `${w}/tickets/${ticket.key}`, `${w}/my-work`, `${w}/docs`, `${w}/docs?doc=${doc.id}`, `${w}/directory`, `${w}/search`,
      `${w}/automation`, `${w}/recent`, `${w}/saved`, `${w}/drafts`, `${w}/settings`, `${w}/settings/account`,
      `${w}/settings/notifications`, `${w}/settings/appearance`, `${w}/settings/recent`, `${w}/settings/apps`,
      `${w}/settings/space-trash`, `${w}/settings/admin`, '/account', '/',
    ],
  }
}

/** Waits until the screen has nothing left to fetch or draw, and checks that no text shows as its key. */
async function checkScreen(page: Page, address: string) {
  await page.waitForLoadState('networkidle')
  await expect(page.locator('h1, h2').filter({ visible: true }).first(), address).toBeVisible()
  expect(await page.locator('body').innerText(), address).not.toMatch(KEY)
}

for (const locale of ['en-US', 'ko-KR']) {
  test(`every main screen has its texts in ${locale}`, async ({ page, request }) => {
    test.setTimeout(180_000)
    const { screens } = await seed(request)
    await logIn(page, accountA.email)
    await page.evaluate((chosen) => localStorage.setItem('penfii.locale', chosen), locale)
    for (const address of screens) {
      await page.goto(address)
      await checkScreen(page, address)
    }
  })
}

test('a screen of the part keeps its texts when the language is switched while it is open', async ({ page, request }) => {
  const { w } = await seed(request)
  await logIn(page, accountA.email)
  await page.goto(`${w}/settings/appearance`)
  await expect(page.getByRole('heading', { name: 'Display' }).first()).toBeVisible()
  // PFI-358: the language is one choice of a radio group. It moves when the texts of that language are in, not on the click itself.
  await page.getByRole('radio', { name: '한국어' }).click()
  await expect(page.getByRole('heading', { name: '화면' }).first()).toBeVisible()
  await expect(page.getByRole('radio', { name: '한국어' })).toBeChecked()
  await checkScreen(page, 'appearance after the switch')
  await page.getByRole('radio', { name: 'English' }).click()
  await expect(page.getByRole('heading', { name: 'Display' }).first()).toBeVisible()
  await expect(page.getByRole('radio', { name: 'English' })).toBeChecked()
})

/** Quick jump is fetched when the browser is idle, with its texts: held back here so that only the screen asks for the part. */
const noIdleFetch = () => { window.requestIdleCallback = () => 0 }

test('the home screen needs no part, and a Work or Docs screen asks for it without waiting for its code', async ({ page, request }) => {
  const { w, project } = await seed(request)
  await logIn(page, accountA.email)
  await page.addInitScript(noIdleFetch)
  // The document the sign-in landed on fetches the part itself once it is idle: it is left before anything is counted.
  await page.goto('about:blank')

  const asked: string[] = []
  page.on('request', (sent) => { if (PART.test(new URL(sent.url()).pathname)) asked.push(sent.url()) })
  await page.goto(w)
  await checkScreen(page, 'home')
  expect(asked, 'the first screen fetched the part').toEqual([])

  for (const [address, chunk] of [[`${project}/work`, 'ProjectsPage'], [`${w}/docs`, 'DocsScreen']] as const) {
    const code = new RegExp(`/assets/${chunk}-[\\w-]+\\.js$`)
    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    await page.route(code, async (route) => {
      await held
      await route.continue()
    })
    const texts = page.waitForRequest((sent) => PART.test(new URL(sent.url()).pathname))
    await page.goto(address, { waitUntil: 'commit' })
    // The screen's code is on hold: the request for the texts is made all the same.
    await texts
    release()
    await checkScreen(page, address)
    await page.unroute(code)
  }
})

test('says to reload when the texts of a screen cannot be fetched', async ({ page, request, allowProblem }) => {
  const { w } = await seed(request)
  await logIn(page, accountA.email)
  await page.addInitScript(noIdleFetch)
  allowProblem(/pages\.en-|Failed to fetch dynamically imported module|net::ERR_FAILED/)
  await page.route(PART, (route) => route.abort())
  await page.goto(`${w}/drafts`)
  await expect(page.getByRole('alert')).toContainText('Reload')
  await expect(page.getByRole('button', { name: 'Reload' })).toBeVisible()
})
