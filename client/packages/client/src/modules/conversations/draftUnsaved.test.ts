// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, endSession } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getDraft: vi.fn(), saveDraft: vi.fn(), closeDraft: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { claimTab } from '../../app/tabDrafts'
import { purgeUserStorage } from '../../app/userBoundary'
import { createDraftController, type DraftKind, type DraftNotice } from './draftController'
import { readUnsaved, unsavedKey, writeUnsaved } from './unsavedCopy'

/** What the API client throws while the browser is offline; a lost connection throws a TypeError. */
const offline = () => new ApiError(0, 'offline', 'You are offline')
const stored = (body: string, generation: string, version = 1) => ({ id: 'd', version, generation, payload: { schemaVersion: 2, body } })
const key = unsavedKey('me', 'CHANNEL_COMPOSE', 'c1')
const GENERATION = '01890000-0000-7000-8000-000000000001'
const NEWER = '01990000-0000-7000-8000-000000000001'

/** A compose box as `useServerDraft` drives it: what the controller puts in is reported back as its text. */
function box(kind: DraftKind = 'CHANNEL_COMPOSE', contextId = 'c1', owner = 'me') {
  const state = { text: '', notice: null as DraftNotice | null }
  const controller = createDraftController({
    kind,
    contextId,
    owner,
    fill: (body) => { if (state.text === '') state.text = body },
    replace: (body) => { state.text = body; controller.update(body) },
    notice: (notice) => { state.notice = notice },
  })
  const type = (text: string) => { state.text = text; controller.update(text) }
  type(state.text)
  return { controller, state, type }
}
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)

beforeEach(async () => {
  await claimTab()
  vi.useFakeTimers()
  api.getDraft.mockResolvedValue(null)
  api.saveDraft.mockImplementation((input: { generation: string; payload: { body: string } }) => Promise.resolve(stored(input.payload.body, input.generation)))
  api.closeDraft.mockResolvedValue(undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('text that could not be saved (PFI-258)', () => {
  it('is kept in this tab and tried again with a growing pause until it is saved', async () => {
    api.saveDraft.mockRejectedValue(offline())
    const { type } = box()
    type('hello')
    // Before the first save: a reload now loses nothing.
    expect(readUnsaved(key)?.body).toBe('hello')
    await wait(800)
    await wait(2_000)
    await wait(3_999)
    expect(api.saveDraft).toHaveBeenCalledTimes(2)
    api.saveDraft.mockImplementation(() => Promise.resolve(stored('hello', GENERATION)))
    await wait(1)
    expect(api.saveDraft).toHaveBeenCalledTimes(3)
    expect(readUnsaved(key)).toBeNull()
    await wait(120_000)
    expect(api.saveDraft).toHaveBeenCalledTimes(3)
  })

  it('is tried at once when the network or the tab comes back', async () => {
    api.saveDraft.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    api.saveDraft.mockRejectedValue(new ApiError(503, 'unavailable', 'later'))
    const { type } = box()
    type('hello')
    await wait(800)
    window.dispatchEvent(new Event('online'))
    await wait(0)
    expect(api.saveDraft).toHaveBeenCalledTimes(2)
    document.dispatchEvent(new Event('visibilitychange'))
    await wait(0)
    expect(api.saveDraft).toHaveBeenCalledTimes(3)
  })

  it('waits as long as a 429 asks, and does not repeat a refusal', async () => {
    api.saveDraft.mockRejectedValueOnce(new ApiError(429, 'rate_limited', 'slow', { retryAfterSeconds: 30 }))
    api.saveDraft.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    const { type } = box()
    type('hello')
    await wait(800)
    await wait(29_999)
    expect(api.saveDraft).toHaveBeenCalledTimes(1)
    await wait(1)
    await wait(600_000)
    expect(api.saveDraft).toHaveBeenCalledTimes(2)
    expect(readUnsaved(key)?.body).toBe('hello')
  })

  it('is still there after the box was left, or the page loaded again, and is saved then', async () => {
    api.saveDraft.mockRejectedValue(offline())
    api.getDraft.mockRejectedValue(offline())
    const first = box('THREAD_COMPOSE', 't1')
    first.type('a reply')
    first.controller.dispose()
    await wait(60_000)
    // The leave itself tried once; a box that is gone tries no more.
    expect(api.saveDraft).toHaveBeenCalledTimes(1)
    const again = box('THREAD_COMPOSE', 't1')
    expect(again.state.text).toBe('a reply')
    await wait(0)
    api.saveDraft.mockImplementation(() => Promise.resolve(stored('a reply', GENERATION)))
    window.dispatchEvent(new Event('online'))
    await wait(0)
    expect(readUnsaved(unsavedKey('me', 'THREAD_COMPOSE', 't1'))).toBeNull()
    expect(again.state.text).toBe('a reply')
  })

  it('goes when the box is emptied or sent, and a send ends the session no save of which arrived', async () => {
    api.saveDraft.mockRejectedValue(offline())
    const { controller, type } = box()
    type('hello')
    const session = controller.sendingSession()
    expect(session).toBe(readUnsaved(key)?.generation)
    type('')
    expect(readUnsaved(key)).toBeNull()
    expect(api.closeDraft).toHaveBeenCalledWith('CHANNEL_COMPOSE', 'c1', session)
    await wait(600_000)
    expect(api.saveDraft).not.toHaveBeenCalled()
  })

  it('does not come back when it was being sent and its session is over (the answer was lost)', async () => {
    const { controller, type } = box()
    api.saveDraft.mockRejectedValue(offline())
    type('sent already')
    controller.sendingSession()
    expect(readUnsaved(key)?.sending).toBe(true)
    controller.dispose()
    await wait(0)
    api.saveDraft.mockClear()
    api.saveDraft.mockRejectedValue(new ApiError(409, 'draft_closed', 'over'))
    const { state } = box()
    await wait(0)
    expect(state.text).toBe('')
    expect(readUnsaved(key)).toBeNull()
    await wait(600_000)
    expect(api.saveDraft).toHaveBeenCalledTimes(1)
  })

  it('does not come back after a reload without the network either', async () => {
    writeUnsaved(key, { generation: GENERATION, version: 1, body: 'sent already', sending: true })
    api.getDraft.mockRejectedValue(offline())
    api.saveDraft.mockRejectedValue(new ApiError(409, 'draft_closed', 'over'))
    const { state } = box()
    await wait(2_000)
    expect(state.text).toBe('')
    expect(readUnsaved(key)).toBeNull()
  })

  it('gives way to a newer Draft of the same session and is offered back', async () => {
    writeUnsaved(key, { generation: GENERATION, version: 1, body: 'older here' })
    api.getDraft.mockResolvedValue(stored('typed on the phone', GENERATION, 3))
    const { state } = box()
    await wait(0)
    expect(state.text).toBe('typed on the phone')
    expect(api.saveDraft).not.toHaveBeenCalled()
    expect(state.notice?.kind).toBe('replaced')
    if (state.notice?.kind === 'replaced') state.notice.undo()
    expect(state.text).toBe('older here')
    await wait(800)
    expect(api.saveDraft.mock.calls[0]?.[0]).toMatchObject({ payload: { body: 'older here' } })
  })

  it.each([['never saved', null], ['saved once and typed on', 2]])('%s, goes on in a session of its own when another device has sent meanwhile', async (_, version) => {
    writeUnsaved(key, { generation: GENERATION, version, body: 'never sent' })
    api.saveDraft.mockRejectedValueOnce(new ApiError(409, 'draft_closed', 'over'))
    const { state } = box()
    await wait(0)
    expect(state.text).toBe('never sent')
    expect(api.saveDraft).toHaveBeenCalledTimes(2)
    const fresh = api.saveDraft.mock.calls[1]![0] as { generation: string; expectedVersion?: number }
    expect(fresh.generation > GENERATION).toBe(true)
    expect(fresh.expectedVersion).toBeUndefined()
    expect(readUnsaved(key)).toBeNull()
  })

  it('starts the session of its own after the server\'s, also when another device\'s clock is ahead', async () => {
    const ahead = 'fff00000-0000-7000-8000-000000000001'
    writeUnsaved(key, { generation: GENERATION, version: null, body: 'never sent' })
    api.saveDraft.mockRejectedValueOnce(new ApiError(409, 'draft_closed', 'over', { currentGeneration: ahead }))
    box()
    await wait(0)
    expect((api.saveDraft.mock.calls[1]![0] as { generation: string }).generation > ahead).toBe(true)
  })

  it.each([['never saved', null], ['saved once and typed on', 2]])('%s, is offered beside a newer Draft of another session', async (_, version) => {
    api.getDraft.mockResolvedValue(stored('on the phone', NEWER))
    writeUnsaved(key, { generation: GENERATION, version, body: 'typed offline' })
    const { state } = box()
    await wait(0)
    expect(state.text).toBe('on the phone')
    expect(state.notice?.kind).toBe('replaced')
    if (state.notice?.kind === 'replaced') state.notice.undo()
    expect(state.text).toBe('typed offline')
  })

  it('that was being sent is not offered beside a newer Draft, and typing on takes the mark off', async () => {
    api.getDraft.mockResolvedValue(stored('on the phone', NEWER))
    writeUnsaved(key, { generation: GENERATION, version: 1, body: 'sent', sending: true })
    const sent = box()
    await wait(0)
    expect(sent.state.notice).toBeNull()
    expect(readUnsaved(key)).toBeNull()
    sent.controller.dispose()
    api.getDraft.mockResolvedValue(null)
    api.saveDraft.mockRejectedValue(offline())
    const next = box('CHANNEL_COMPOSE', 'c2')
    next.type('one')
    next.controller.sendingSession()
    next.type('one more')
    expect(readUnsaved(unsavedKey('me', 'CHANNEL_COMPOSE', 'c2'))).toMatchObject({ body: 'one more' })
    expect(readUnsaved(unsavedKey('me', 'CHANNEL_COMPOSE', 'c2'))?.sending).toBeUndefined()
  })

  it('saves over an older server Draft, also when only the answer to its own save was lost', async () => {
    writeUnsaved(key, { generation: GENERATION, version: null, body: 'hello world' })
    api.getDraft.mockResolvedValue(stored('hello', GENERATION, 1))
    const { state } = box()
    await wait(0)
    expect(state.text).toBe('hello world')
    expect(api.saveDraft.mock.calls[0]?.[0]).toMatchObject({ expectedVersion: 1, payload: { body: 'hello world' } })
    expect(readUnsaved(key)).toBeNull()
  })

  it('belongs to the person: another sees none of it, a sign-out removes it, and nothing writes it back', async () => {
    api.saveDraft.mockRejectedValue(offline())
    const mine = box()
    mine.type('private')
    expect(box('CHANNEL_COMPOSE', 'c1', 'other').state.text).toBe('')
    endSession()
    purgeUserStorage()
    mine.type('private and more')
    mine.controller.dispose()
    await wait(600_000)
    expect(readUnsaved(key)).toBeNull()
  })
})
