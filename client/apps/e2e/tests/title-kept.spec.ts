import { randomUUID } from 'node:crypto'
import type { Page, Route } from '@playwright/test'
import { expect, test } from '../support/test'
import { accountA, accountB } from '../support/accounts'
import { apiAs, logIn } from '../support/api'
import { heldSockets } from '../support/sockets'

// UI-4 P-2: a Ticket title typed and not saved when the session ends is still there for the same person, and only for them.

const kept = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('penfii.keptEdit')))

test('a title typed when the session ends comes back to the same person, against what it started from', async ({ page, request, allowProblem }) => {
  // The sessions are ended on purpose, and the last save is over a newer title.
  allowProblem(/^401 /)
  allowProblem(/status of 401/)
  // The live connection of the ended session may try again before the page has left.
  allowProblem(/^WebSocket error: \S+\/v1\/ws\/\S+ \(Unauthorized: 401\)/)
  allowProblem(/^409 PATCH \S+\/v1\/tickets\//)
  allowProblem(/status of 409/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const project = await owner.createProject(workspaceId, `QA title ${randomUUID().slice(0, 5)}`)
  const response = await request.post(`/v1/projects/${project.id}/tickets`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { title: 'Saved title' } })
  expect(response.ok(), await response.text()).toBe(true)
  const ticket = (await response.json()) as { id: string }
  const url = `/w/${workspaceId}/projects/${project.id}/work?panel=ticket:${ticket.id}`
  const title = page.getByRole('textbox', { name: 'Title' })
  const offer = page.getByRole('group', { name: 'You have an edit that was not saved' })
  const stored = async () => (await (await request.get(`/v1/tickets/${ticket.id}`, { headers: { 'x-penfii-client': '1' } })).json()) as { title: string; revisionNo: number }

  const live = await heldSockets(page, /\/v1\/ws\//)

  /**
   * Types over the title and ends the session with the box still in use. Who notices first is chosen here, not left to
   * timing: the save that follows, or a read (the server closes the live connection with "session ended" and the page
   * leaves before anything is pressed). The typed text is kept either way.
   */
  const typeAndLoseTheSession = async (typed: string, noticedBy: 'save' | 'read') => {
    const opened = live.connections()
    await page.goto(url)
    await title.fill(typed)
    await expect.poll(() => live.connections()).toBeGreaterThan(opened)
    if (noticedBy === 'read') {
      await page.context().clearCookies()
      await live.close(4401, 'session ended')
    } else {
      // Every other request waits until the save has been refused, so none of them can take the page away first.
      const isSave = (method: string, address: string) => method === 'PATCH' && address.endsWith(`/v1/tickets/${ticket.id}`)
      const refused = page.waitForResponse((answer) => isSave(answer.request().method(), answer.url()) && answer.status() === 401)
      const holdOthers = async (route: Route) => {
        if (!isSave(route.request().method(), route.request().url())) await refused
        await route.fallback()
      }
      await page.route('**/v1/**', holdOthers)
      await page.context().clearCookies()
      await title.press('Enter')
      await refused
      await page.unroute('**/v1/**', holdOthers)
    }
    await expect(page.getByRole('heading', { name: 'Your session has expired' })).toBeVisible()
    expect(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('penfii.keptEdit')).map(([, value]) => (JSON.parse(value) as { text: string }).text))).toEqual([typed])
  }

  await logIn(page, accountA.email)
  await typeAndLoseTheSession('Typed title', 'read')
  await logIn(page, accountA.email)
  await page.goto(url)
  await expect(title).toHaveValue('Saved title')
  // Held while the offer stands: choosing the field goes to the offer, and nothing typed replaces what was kept.
  await expect(title).not.toBeEditable()
  await title.click()
  await expect(offer.getByRole('button', { name: 'Continue editing' })).toBeFocused()
  await offer.getByRole('button', { name: 'Continue editing' }).click()
  await expect(title).toHaveValue('Typed title')
  await expect(title).toBeFocused()
  await title.press('Enter')
  await expect.poll(async () => (await stored()).title).toBe('Typed title')
  // Saved: not offered again.
  await page.reload()
  await expect(title).toHaveValue('Typed title')
  await expect(offer).toHaveCount(0)
  expect(await kept(page)).toEqual([])

  // Someone else renamed it meanwhile: the conflict, never an overwrite.
  await typeAndLoseTheSession('Mine', 'save')
  const renamed = await request.patch(`/v1/tickets/${ticket.id}`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { expectedRevision: (await stored()).revisionNo, title: 'Theirs' } })
  expect(renamed.ok(), await renamed.text()).toBe(true)
  await logIn(page, accountA.email)
  await page.goto(url)
  await offer.getByRole('button', { name: 'Continue editing' }).click()
  await title.press('Enter')
  await expect(page.getByRole('alert', { name: 'Someone else changed this ticket first' })).toBeVisible()
  expect((await stored()).title).toBe('Theirs')
  await page.getByRole('button', { name: 'Discard mine…' }).click()
  await page.getByRole('button', { name: 'Discard my changes and load the latest' }).click()
  await expect(title).toHaveValue('Theirs')
  await expect(offer).toHaveCount(0)

  // Another person signs in instead: nothing of it is left.
  await typeAndLoseTheSession('Not for them', 'read')
  await logIn(page, accountB.email)
  expect(await kept(page)).toEqual([])
})
