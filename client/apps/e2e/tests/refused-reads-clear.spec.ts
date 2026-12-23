import { randomUUID } from 'node:crypto'
import { request as newRequest, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { accountA } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { userSocketReady } from '../support/multiUser'
import { expect, test } from '../support/test'

// PFI-241: rows that were read leave the screen when reading them again is refused. The user socket is cut, so no
// notice says what changed: only the refusal of the read made on coming back to the tab can clear them.

async function call<T = unknown>(request: APIRequestContext, method: string, path: string, data?: unknown): Promise<T> {
  const response = await request.fetch(path, { method, headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data })
  const text = await response.text()
  if (!response.ok()) throw new Error(`${method} ${path} -> ${response.status()}: ${text}`)
  return (text ? JSON.parse(text) : undefined) as T
}

async function cuttable(context: BrowserContext) {
  let cut = false
  const open = new Set<{ close: () => Promise<void> }>()
  await context.routeWebSocket(/\/v1\/ws\/user/, (socket) => {
    if (cut) return void socket.close()
    socket.connectToServer()
    open.add(socket)
  })
  return async () => { cut = true; await Promise.all([...open].map((socket) => socket.close())); open.clear() }
}

/** Comes back to the tab long after its answers stopped being current. */
async function comeBack(page: Page) {
  await page.clock.fastForward('10:00')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange', { bubbles: true })))
}

test('the people of a private channel and the invitations table are emptied once their reads are refused', async ({ browser, request }) => {
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const admin = await owner.newPerson(workspaceId, 'refused', 'ADMIN')
  const mate = await owner.newPerson(workspaceId, 'mate')
  // Their ids are asked on a sign-in of their own: one on `request` would replace the owner's.
  const idOf = async (email: string) => {
    const own = await newRequest.newContext({ baseURL: process.env.E2E_BASE_URL })
    try {
      return (await (await apiAs(own, email)).me()).id
    } finally {
      await own.dispose()
    }
  }
  const adminId = await idOf(admin.email)
  const mateId = await idOf(mate.email)
  const tag = randomUUID().slice(0, 8)
  const channel = await call<{ id: string }>(request, 'POST', `/v1/workspaces/${workspaceId}/channels`, { name: `qa-refused-${tag}`, visibility: 'PRIVATE' })
  await call(request, 'PUT', `/v1/channels/${channel.id}/members/${adminId}`, {})
  await call(request, 'PUT', `/v1/channels/${channel.id}/members/${mateId}`, {})
  const invited = `qa-refused-${tag}@example.test`
  await call(request, 'POST', `/v1/workspaces/${workspaceId}/invitations`, { email: invited, role: 'MEMBER' })

  const context = await browser.newContext({ baseURL: process.env.E2E_BASE_URL, locale: 'en-US', serviceWorkers: 'block' })
  try {
    const cut = await cuttable(context)
    const open = async (url: string) => {
      const page = await context.newPage()
      await page.clock.install()
      // The context's pages share one session: only the first one finds a sign-in form.
      if (context.pages().length === 1) await logIn(page, admin.email)
      const ready = userSocketReady(page)
      await page.goto(url)
      await ready
      return page
    }
    // A member who does not run the channel sees its people from the header, not from the channel's settings.
    const people = await open(`/w/${workspaceId}/c/${channel.id}`)
    await people.getByRole('button', { name: 'Add people' }).click()
    await expect(people.getByRole('dialog').getByText(mate.name)).toBeVisible()
    const invitations = await open(`/w/${workspaceId}/settings/admin/invitations`)
    await expect(invitations.getByText(invited).first()).toBeVisible()

    await cut()
    await call(request, 'DELETE', `/v1/channels/${channel.id}/members/${adminId}`)
    await call(request, 'PATCH', `/v1/workspaces/${workspaceId}/members/${adminId}`, { role: 'MEMBER' })

    await comeBack(people)
    await expect(people.getByText(mate.name)).toHaveCount(0)
    await comeBack(invitations)
    await expect(invitations.getByText(invited)).toHaveCount(0)
  } finally {
    await context.close()
  }
})
