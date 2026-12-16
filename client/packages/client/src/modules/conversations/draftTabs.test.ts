// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getDraft: vi.fn(), saveDraft: vi.fn(), closeDraft: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { createDraftController, type DraftNotice } from './draftController'

/** PR-M1: one conversation open in two tabs of one person. Two controllers, one fake server, one fake BroadcastChannel. */

class FakeChannel {
  static all = new Set<FakeChannel>()
  private listeners = new Set<(event: MessageEvent) => void>()
  constructor(readonly name: string) { FakeChannel.all.add(this) }
  postMessage(data: unknown) { for (const other of FakeChannel.all) if (other !== this && other.name === this.name) other.listeners.forEach((fn) => fn({ data } as MessageEvent)) }
  addEventListener(_type: string, fn: (event: MessageEvent) => void) { this.listeners.add(fn) }
  removeEventListener(_type: string, fn: (event: MessageEvent) => void) { this.listeners.delete(fn) }
  close() { FakeChannel.all.delete(this) }
}

/** What the server holds, answering as the real one does for a save with a stale version. */
const server = { version: 0, generation: '', body: '', closed: new Set<string>() }
/** Closes of a Draft's input session that are held, so a save can reach the server before the close of the same session does. */
const closing = { held: false, queue: [] as string[] }

function tab() {
  const state: { text: string; notice: DraftNotice | null } = { text: '', notice: null }
  const controller = createDraftController({
    kind: 'DM_COMPOSE',
    contextId: 'c1',
    fill: (body) => { state.text = body },
    replace: (body) => { state.text = body },
    notice: (notice) => { state.notice = notice },
  })
  return {
    state,
    controller,
    type: (text: string) => { state.text = text; controller.update(text) },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  Object.assign(server, { version: 0, generation: '', body: '' })
  server.closed.clear()
  closing.held = false
  closing.queue = []
  api.getDraft.mockImplementation(() => Promise.resolve(server.version === 0 ? null : { id: 'd', version: server.version, generation: server.generation, payload: { schemaVersion: 2, body: server.body } }))
  api.closeDraft.mockImplementation((_kind: string, _context: string, generation: string) => {
    if (closing.held) closing.queue.push(generation)
    else server.closed.add(generation)
    return Promise.resolve(undefined)
  })
  api.saveDraft.mockImplementation((request: { generation: string; expectedVersion?: number; payload: { body: string } }) => {
    // A session that ended (it was sent) takes no more saves, as the server does.
    if (server.closed.has(request.generation)) return Promise.reject(new ApiError(409, 'draft_closed', 'over'))
    if (request.expectedVersion !== undefined && request.expectedVersion !== server.version) {
      return Promise.reject(new ApiError(409, 'draft_conflict', 'newer', { currentVersion: server.version }))
    }
    Object.assign(server, { version: server.version + 1, generation: request.generation, body: request.payload.body })
    return Promise.resolve({ id: 'd', version: server.version, generation: request.generation, payload: request.payload })
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  FakeChannel.all.clear()
  vi.clearAllMocks()
})

async function twoTabsOnOneBase() {
  const one = tab()
  const two = tab()
  one.type('base')
  await vi.advanceTimersByTimeAsync(800)
  // The second tab takes the saved Draft as it is.
  expect(two.state.text).toBe('base')
  return { one, two }
}

describe('two tabs of one conversation', () => {
  it('takes a continuation of its own text silently', async () => {
    const { one, two } = await twoTabsOnOneBase()
    two.type('base and more')
    await vi.advanceTimersByTimeAsync(800)
    expect(one.state.text).toBe('base and more')
    expect(one.state.notice).toBeNull()
  })

  it('says so in both tabs when each typed something else after the same base, and loses neither text', async () => {
    const { one, two } = await twoTabsOnOneBase()
    // Both type before either save reaches the other: the first save is answered, the second is refused as stale and retried.
    one.type('base AAA')
    two.type('base BBB')
    await vi.advanceTimersByTimeAsync(800)
    await vi.advanceTimersByTimeAsync(0)

    // The tab that was typing keeps its text and offers the other Draft.
    expect(two.state.text).toBe('base BBB')
    expect(two.state.notice?.kind).toBe('kept')
    // The other tab was not typing, so it shows the newer Draft, says so, and "내 글로 되돌리기" gives its own text back.
    const notice = one.state.notice
    expect(notice?.kind).toBe('replaced')
    if (notice?.kind === 'replaced') notice.undo()
    expect(one.state.text).toBe('base AAA')
  })

  // F1 (chat-attachments' cross-check of PR-M1): the text sent in one tab came back into its box, with no word, from another tab
  // that had gone on typing from it, and a reload showed it too (a re-send would duplicate it).
  describe('a message sent in one tab', () => {
    it('does not come back into that tab from a tab that had typed on after it (that tab\'s save is refused: its own session)', async () => {
      const { one, two } = await twoTabsOnOneBase()
      two.type('base more')
      one.type('')
      await vi.advanceTimersByTimeAsync(800)
      await vi.advanceTimersByTimeAsync(0)
      expect(one.state.text, 'the sent text is not put back').toBe('')
      expect(one.state.notice).toBeNull()
      // The other tab keeps what it typed: it is its own text, and goes on as a Draft of its own.
      expect(two.state.text).toBe('base more')
    })

    it('does not come back either when the other tab\'s save reached the server before the close of the sent session did', async () => {
      const { one, two } = await twoTabsOnOneBase()
      closing.held = true
      two.type('base more')
      await vi.advanceTimersByTimeAsync(800)
      // Tab 1 has taken the continuation; it sends it: the close is on its way, the other tab's save was answered first.
      expect(one.state.text).toBe('base more')
      one.type('')
      await vi.advanceTimersByTimeAsync(800)
      await vi.advanceTimersByTimeAsync(0)
      expect(one.state.text).toBe('')
      expect(one.state.notice).toBeNull()
    })
  })

  // S4 of the same cross-check: a tab that never typed (its text came from the Draft) has nothing of its own to give back.
  it('gives no "replaced" note to a tab that never typed', async () => {
    const one = tab()
    const two = tab()
    one.type('alpha beta gamma')
    await vi.advanceTimersByTimeAsync(800)
    expect(two.state.text).toBe('alpha beta gamma')
    one.type('alpha gamma delta')
    await vi.advanceTimersByTimeAsync(800)
    expect(two.state.text).toBe('alpha gamma delta')
    expect(two.state.notice, 'a tab that only ever showed the Draft is not told it was replaced').toBeNull()
  })

  // Step 9: a tab that typed on after a message that was then sent from another tab holds the sent text as its first part;
  // sending it as it stands would repeat it. It is said, quietly, with one action that removes exactly that part.
  describe('a tab whose text begins with what another tab sent', () => {
    const sendFrom = async (one: ReturnType<typeof tab>) => {
      one.controller.sendingSession()
      one.type('')
      await vi.advanceTimersByTimeAsync(0)
    }

    it('says the first part was sent, keeps the text, and removes exactly that part when asked', async () => {
      const { one, two } = await twoTabsOnOneBase()
      two.type('base more')
      await sendFrom(one)
      expect(two.state.text, 'the typed text is kept').toBe('base more')
      const notice = two.state.notice
      expect(notice?.kind).toBe('sent')
      if (notice?.kind !== 'sent') return
      expect(notice.sent).toBe('base')
      notice.remove()
      expect(two.state.text).toBe(' more')
      expect(two.state.notice).toBeNull()
    })

    it('says nothing when the text was only cleared, not sent', async () => {
      const { one, two } = await twoTabsOnOneBase()
      two.type('base more')
      one.type('')
      await vi.advanceTimersByTimeAsync(0)
      expect(two.state.text).toBe('base more')
      expect(two.state.notice).toBeNull()
    })

    it('says nothing for text cleared after a send that failed (the box was typed in again before)', async () => {
      const { one, two } = await twoTabsOnOneBase()
      two.type('base more')
      one.controller.sendingSession()
      // The send failed; the person typed again, then cleared the box by hand.
      one.type('ba')
      one.type('')
      await vi.advanceTimersByTimeAsync(0)
      expect(two.state.notice).toBeNull()
    })

    it('says nothing when the other tab\'s text does not begin with the sent text', async () => {
      const { one, two } = await twoTabsOnOneBase()
      two.type('different')
      await sendFrom(one)
      expect(two.state.text).toBe('different')
      expect(two.state.notice).toBeNull()
    })

    it('does not remove anything the person has since changed at the start', async () => {
      const { one, two } = await twoTabsOnOneBase()
      two.type('base more')
      await sendFrom(one)
      const notice = two.state.notice
      two.type('BASE more')
      if (notice?.kind !== 'sent') throw new Error('expected the sent note')
      notice.remove()
      expect(two.state.text).toBe('BASE more')
    })
  })
})

