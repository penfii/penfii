import { randomUUID } from 'node:crypto'
import { expect, test } from '../support/test'
import { accountA, passwordFor } from '../support/accounts'
import { apiAs, deviceOf } from '../support/api'
import { CUT_SOCKET } from '../support/sockets'
import { fault } from '../support/faults'

// PFI-271 scenario 5 (PFI-264 + 266 + 267 + 268 + 269): the object store stops while people work. An upload says that
// storage does not answer and the text being written stays; no connection status shows, since the server answers;
// `doctor` names only storage. A core-api that then goes away and comes back shows the status and drops it again, and
// everything recovers with nothing done to it by hand.
// It stops services of its stack, so it runs alone: E2E_FAULTS=1 apps/e2e/run.sh pfi271-5-storage-down.spec.ts

const NOT_UPLOADED = '저장소가 잠시 응답하지 않아 올리지 못했습니다. 잠시 후 다시 시도하세요.'
const DRAFT = '저장소가 멈춘 동안 쓰던 글'

test.use({ locale: 'ko-KR' })
test.skip(process.env.E2E_FAULTS !== '1', 'set E2E_FAULTS=1 (run.sh then stops and starts services of its stack)')

test('a stopped object store is said as such, and a restarted server is recovered from', async ({ page, request, allowProblem }) => {
  test.setTimeout(300_000)
  // The failed upload, and what a browser says while core-api is away.
  allowProblem(CUT_SOCKET)
  allowProblem(/\b50[234]\b/)
  const owner = await apiAs(request, accountA.email)
  const workspaceId = await owner.workspaceId()
  const channel = await owner.createChannel(workspaceId, `e2e-storage-${randomUUID().slice(0, 6)}`)
  const elsewhere = await owner.createChannel(workspaceId, `e2e-load-${randomUUID().slice(0, 6)}`)

  // A small mixed load of another device beside the screen: reads and writes that need no file.
  const device = await deviceOf(accountA.email)
  const answers: number[] = []
  let working = true
  const load = (async () => {
    for (let at = 0; working; at++) {
      const answer = at % 3 === 0
        ? device.post(`/v1/conversations/${elsewhere.conversationId}/messages`, { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { bodyMd: `load ${at}` } })
        : device.get(at % 3 === 1 ? `/v1/conversations/${elsewhere.conversationId}/messages` : `/v1/workspaces/${workspaceId}/members`)
      answers.push(await answer.then((response) => response.status(), () => 0))
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  })()
  /** Waits for `count` more answers of the load and gives them. */
  const next = async (count: number) => {
    const from = answers.length
    await expect.poll(() => answers.length).toBeGreaterThanOrEqual(from + count)
    return answers.slice(from)
  }

  try {
    const login = await page.request.post('/v1/session/login', { headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID() }, data: { email: accountA.email, password: passwordFor(accountA.email) } })
    expect(login.ok(), await login.text()).toBe(true)
    await page.goto(`/w/${workspaceId}/c/${channel.conversationId}`)
    const composer = page.locator('.conversation > .column:not(.thread-column) > .composer')
    const box = composer.getByRole('textbox')
    const pill = page.locator('.connection-pill')
    await box.fill(DRAFT)
    expect((await next(3)).filter((status) => status >= 300 || status === 0)).toEqual([])

    expect((await fault('stop-storage')).status).toBe(0)
    const refused = page.waitForResponse((response) => response.request().method() === 'PUT' && /\/v1\/files\/[^/]+\/content$/.test(response.url()))
    await composer.locator('input[type=file]').first().setInputFiles({ name: 'down.txt', mimeType: 'text/plain', buffer: Buffer.from('down') })
    expect((await refused).status()).toBe(503)
    await expect(composer.locator('.upload-failure').getByRole('alert')).toHaveText(NOT_UPLOADED)
    await expect(box).toHaveValue(DRAFT)
    expect((await next(9)).filter((status) => status >= 300 || status === 0)).toEqual([])
    await expect(pill).toHaveCount(0)

    const doctor = await fault('doctor')
    expect([...doctor.output.matchAll(/^FAIL\s+(\S+)/gm)].map((found) => found[1]), doctor.output).toEqual(['storage'])

    expect((await fault('stop-core')).status).toBe(0)
    await expect(pill).toBeVisible()
    await expect(box).toHaveValue(DRAFT)
    // core-api starts while the store is still stopped.
    const started = await fault('start-core')
    expect(started.status, started.output).toBe(0)
    // The client's next try can be up to 30 seconds away (its reconnect backoff).
    await expect(pill).toHaveCount(0, { timeout: 45_000 })
    expect((await next(3)).filter((status) => status >= 300 || status === 0)).toEqual([])

    expect((await fault('start-storage')).status).toBe(0)
    await expect(box).toHaveValue(DRAFT)
    const stored = page.waitForResponse((response) => response.request().method() === 'PUT' && /\/v1\/files\/[^/]+\/content$/.test(response.url()))
    await composer.getByRole('button', { name: '다시 시도' }).click()
    expect((await stored).status()).toBe(200)
    await expect(composer.getByRole('alert')).toHaveCount(0)
    await box.press('Enter')
    await expect(box).toHaveValue('')
    await expect(page.getByText(DRAFT)).toBeVisible()
    await expect(page.getByText('down.txt').first()).toBeVisible()
  } finally {
    working = false
    await load
    await device.dispose()
  }
})
