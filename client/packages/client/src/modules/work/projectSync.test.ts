// @vitest-environment jsdom
import { QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../data/queryKeys'
import { FakeWebSocket, installFakeWebSocket } from '../../test/fakeWebSocket'
import { acquireProjectLive, closeAllProjectLive } from './live'
import { clearProjectGone } from './projectGone'
import { noteWriteSent, noteWriteSettled } from '../../data/ownWrites'
import { refreshTicket, refreshTicketChanges } from './refresh'
import { BATCH_MS, BOARD_WAIT_MS, handleProjectFrame, helloFor, newSyncState, visitSyncState } from './projectSync'
import { createQueryClient } from '../../data/queryClient'

function spy() {
  const client = createQueryClient()
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  const keys = () => invalidate.mock.calls.map(([filter]) => JSON.stringify(filter?.queryKey))
  return { client, invalidate, keys, reset: () => invalidate.mockClear() }
}
const key = (value: readonly unknown[]) => JSON.stringify(value)

describe('applying the frames of a Project socket', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('reads what the Project screens show once when the first connection is ready (a Sprint change in between has no record), and keeps the head as its position', () => {
    const { client, keys } = spy()
    const state = newSyncState()
    expect(helloFor(client, 'p', state)).toEqual({ v: 1, type: 'hello', afterChangeSeq: 0 })
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    expect(keys()).toEqual([
      key(queryKeys.projectBoard('p')),
      key(queryKeys.projectPlanning('p')),
      key(queryKeys.projectSchedule('p')),
      key(queryKeys.projectCalendar('p')),
      // PFI-212: the counts of the Project page come from here, and it may be shown from the cache.
      key(queryKeys.projectStatusSummary('p')),
      key(queryKeys.projectWorkflow('p')),
    ])
    expect(state.lastSeq).toBe(7)
  })

  // PFI-221 (e): a read with no answer yet is shared by an invalidation, so the one sent before the socket listened would stand.
  it('reads the Board anew when the first connection is ready while its first read is still on the wire', async () => {
    const client = createQueryClient()
    const answers: Array<(board: string) => void> = []
    const signals: AbortSignal[] = []
    const observer = new QueryObserver(client, { queryKey: queryKeys.projectBoard('p'), queryFn: ({ signal }) => { signals.push(signal); return new Promise<string>((resolve) => answers.push(resolve)) } })
    const stop = observer.subscribe(() => undefined)
    handleProjectFrame(client, 'p', newSyncState(), { type: 'project.ready', projectId: 'p', headSeq: 7 })
    // The first request is not cut off; the second is made once it has answered.
    expect(answers).toHaveLength(1)
    expect(signals[0]!.aborted).toBe(false)
    answers[0]!('before')
    await vi.advanceTimersByTimeAsync(0)
    expect(answers).toHaveLength(2)
    answers[1]!('after the socket listened')
    await vi.advanceTimersByTimeAsync(0)
    expect(client.getQueryData(queryKeys.projectBoard('p'))).toBe('after the socket listened')
    stop()
  })

  it('also reads the Tickets of the Project this tab holds when the first connection is ready (a change between the read and the socket is not replayed), and no Ticket of another Project', () => {
    const { client, keys } = spy()
    client.setQueryData(queryKeys.ticket('t1'), { id: 't1', projectId: 'p', parentId: null })
    client.setQueryData(queryKeys.ticket('t2'), { id: 't2', projectId: 'other', parentId: null })
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    expect(keys()).toContain(key(queryKeys.ticket('t1')))
    expect(keys()).toContain(key(queryKeys.ticketComments('t1')))
    expect(keys()).not.toContain(key(queryKeys.ticket('t2')))
    // A later connection continues from its position: the replay carries the changes, nothing is read as a whole.
    const later = spy()
    later.client.setQueryData(queryKeys.ticket('t1'), { id: 't1', projectId: 'p', parentId: null })
    void helloFor(client, 'p', state)
    handleProjectFrame(later.client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    // Only what has no number in the feed (PFI-325): no Ticket and not the Board.
    expect(later.keys()).toEqual([queryKeys.projectPlanning('p'), queryKeys.projectSchedule('p'), queryKeys.projectCalendar('p'), queryKeys.projectStatusSummary('p'), queryKeys.projectWorkflow('p')].map(key))
  })

  it('refreshes the Ticket a change names, moves its position forward, and ignores a change it already holds', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 8, changeKind: 'ticket.updated', ticketRevisionNo: 3 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toContain(key(queryKeys.ticket('t1')))
    expect(state.lastSeq).toBe(8)
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 8 })
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 5 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toEqual([])
    expect(state.lastSeq).toBe(8)
  })

  it('reads the whole Project again when a number is missing, and goes on from the new one', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 3 })
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't9', changeSeq: 9 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toContain(key(queryKeys.projectCalendar('p')))
    expect(state.lastSeq).toBe(9)
    // The next number in line is an ordinary change again: only its Ticket is read.
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't9', changeSeq: 10 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).not.toContain(key(queryKeys.projectCalendar('p')))
  })

  it('reads the whole Project again on resync_required and takes the head of the next ready as its position', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p' })
    const all = keys()
    for (const expected of [
      queryKeys.projectBoard('p'), queryKeys.projectPlanning('p'), queryKeys.projectSchedule('p'), queryKeys.all.ticket,
      queryKeys.all.ticketComments, queryKeys.all.ticketAttachments, queryKeys.all.ticketHistory, queryKeys.all.ticketDependencies,
      queryKeys.all.sprintResults, queryKeys.all.sprintReport, queryKeys.all.scopeDataset,
    ]) expect(all, key(expected)).toContain(key(expected))
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 3 })
    expect(state.lastSeq).toBe(3)
  })

  it('reads the plan at the next connection although a resync came on the one before', async () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    void helloFor(client, 'p', state)
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p' })
    // The line drops and comes back: a Sprint changed meanwhile has no number, so no replay brings it.
    void helloFor(client, 'p', state)
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    expect(keys().filter((read) => read === key(queryKeys.projectPlanning('p')))).toHaveLength(1)
  })

  it('does not let the held echo of an earlier connection stand for a resync of the new one', async () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    void helloFor(client, 'p', state)
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    noteWriteSent('w-held')
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p', writeId: 'w-held' })
    void helloFor(client, 'p', state)
    // Answered only now, on the next connection, before its ready.
    noteWriteSettled('w-held')
    await vi.advanceTimersByTimeAsync(0)
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    expect(keys().filter((read) => read === key(queryKeys.projectPlanning('p')))).toHaveLength(1)
  })

  it('moves its position past the number a resync_required names, so the next change is no hole (PFI-145)', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    // A Mirror placement took number 8 and is announced as a resync with it.
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p', changeSeq: 8 })
    expect(state.lastSeq).toBe(8)
    // The Ticket change after it is number 9: one Ticket is read, not the whole Project.
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't9', changeSeq: 9 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).not.toContain(key(queryKeys.projectCalendar('p')))
    expect(state.lastSeq).toBe(9)
    // A resync without a number leaves the position alone, and one with an older number never moves it back.
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p' })
    expect(state.lastSeq).toBe(9)
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p', changeSeq: 4 })
    expect(state.lastSeq).toBe(9)
    // Without the number (a server that does not send it) the next change is a hole and reads the Project, as before.
    const old = newSyncState()
    handleProjectFrame(client, 'p', old, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    handleProjectFrame(client, 'p', old, { type: 'project.resync_required', projectId: 'p' })
    handleProjectFrame(client, 'p', old, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    reset()
    handleProjectFrame(client, 'p', old, { type: 'project.ticket.change', projectId: 'p', ticketId: 't9', changeSeq: 9 })
    expect(keys()).toContain(key(queryKeys.projectCalendar('p')))
  })

  it('reads the Project again when it reconnects without a position, or when the server is behind it', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    void helloFor(client, 'p', state)
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 4 })
    // The labels are read only when the whole Project is.
    expect(keys()).toContain(key(queryKeys.projectLabels('p')))

    const behind = newSyncState()
    handleProjectFrame(client, 'p', behind, { type: 'project.ready', projectId: 'p', headSeq: 10 })
    void helloFor(client, 'p', behind)
    reset()
    handleProjectFrame(client, 'p', behind, { type: 'project.ready', projectId: 'p', headSeq: 6 })
    expect(keys()).toContain(key(queryKeys.projectLabels('p')))
    expect(behind.lastSeq).toBe(6)
  })

  it('ignores frames of another Project and frames it does not understand', () => {
    const { client, invalidate } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'other' })
    handleProjectFrame(client, 'p', state, null)
    handleProjectFrame(client, 'p', state, 'text')
    handleProjectFrame(client, 'p', state, { type: 'project.unknown', projectId: 'p' })
    expect(invalidate).not.toHaveBeenCalled()
  })
})

describe('the shared Project socket', () => {
  let sockets: FakeWebSocket[]
  beforeEach(() => {
    vi.useFakeTimers()
    sockets = installFakeWebSocket()
  })
  afterEach(() => {
    closeAllProjectLive()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('is one socket for every screen of the Project, kept for a moment after the last one leaves', () => {
    const { client } = spy()
    const board = acquireProjectLive(client, 'p')
    const timeline = acquireProjectLive(client, 'p')
    vi.advanceTimersByTime(1)
    expect(sockets).toHaveLength(1)
    board()
    timeline()
    // Moving to another screen of the Project: the next one takes it over before it closes.
    const planning = acquireProjectLive(client, 'p')
    vi.advanceTimersByTime(6000)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.readyState).toBe(FakeWebSocket.CONNECTING)
    planning()
    vi.advanceTimersByTime(6000)
    expect(sockets[0]?.readyState).toBe(FakeWebSocket.CLOSED)
  })

  it('asks to continue from the last position it holds when it reconnects, and the replayed change reaches the Ticket', () => {
    const { client, keys, reset } = spy()
    const release = acquireProjectLive(client, 'p')
    vi.advanceTimersByTime(1)
    const first = sockets[0] as FakeWebSocket
    first.open()
    expect(first.sent).toEqual([{ v: 1, type: 'hello', afterChangeSeq: 0 }])
    first.receive({ type: 'project.ready', projectId: 'p', headSeq: 12 })
    first.drop()
    vi.advanceTimersByTime(1600)
    const second = sockets[1] as FakeWebSocket
    second.open()
    expect(second.sent).toEqual([{ v: 1, type: 'hello', afterChangeSeq: 12 }])
    reset()
    second.receive({ type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 13, ticketRevisionNo: 2, changeKind: 'ticket.updated' })
    second.receive({ type: 'project.ready', projectId: 'p', headSeq: 13 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toContain(key(queryKeys.ticket('t1')))
    // Caught up from the feed: the whole Project was not read again.
    expect(keys()).not.toContain(key(queryKeys.projectLabels('p')))
    release()
  })

  it('reads the Project again when the server ends it because the person lost the Project, so an open Ticket finds out at once', async () => {
    const { client, keys, reset } = spy()
    client.setQueryData(queryKeys.ticket('t1'), { id: 't1', projectId: 'p', parentId: null })
    acquireProjectLive(client, 'p')
    vi.advanceTimersByTime(1)
    const socket = sockets[0] as FakeWebSocket
    socket.open()
    socket.receive({ type: 'project.ready', projectId: 'p', headSeq: 3 })
    reset()
    socket.end(4404)
    // No Space has been read here, so nothing says the Project is gone: it is read again as it always was, after the Space is asked.
    await vi.advanceTimersByTimeAsync(0)
    // The Tickets are read again (one now answers "not found": the panel turns into the access-ended view with the person's text).
    expect(keys()).toContain(key(queryKeys.all.ticket))
    expect(keys()).toContain(key(queryKeys.projectBoard('p')))
    vi.advanceTimersByTime(60000)
    expect(sockets, 'no new attempt: the server said this person may not open it').toHaveLength(1)
  })

  it('asks the Space first when the server ends it as "not found", and does not read a Project the Space no longer lists (PFI-178)', async () => {
    const { client, keys, reset } = spy()
    client.setQueryData(queryKeys.space('w'), { teams: [], projects: [{ id: 'q' }], channels: [], dms: [] })
    client.setQueryData(queryKeys.ticket('t1'), { id: 't1', projectId: 'p', parentId: null })
    acquireProjectLive(client, 'p')
    vi.advanceTimersByTime(1)
    const socket = sockets[0] as FakeWebSocket
    socket.open()
    socket.receive({ type: 'project.ready', projectId: 'p', headSeq: 3 })
    reset()
    socket.end(4404)
    await vi.advanceTimersByTimeAsync(0)
    // The Space was asked; the Project's own reads were only marked old (no read is made: none answers "not found").
    expect(keys()).toContain(key(queryKeys.all.space))
    const board = client.getQueryCache().find({ queryKey: queryKeys.projectBoard('p') })
    expect(board === undefined || board.state.fetchStatus === 'idle').toBe(true)
    // An open Ticket of it is still read again, so it finds out.
    expect(keys()).toContain(key(queryKeys.ticket('t1')))
    clearProjectGone('p')
  })

  it('stops reconnecting when it is closed for good', () => {
    const { client } = spy()
    acquireProjectLive(client, 'p')
    vi.advanceTimersByTime(1)
    closeAllProjectLive()
    vi.advanceTimersByTime(10000)
    expect(sockets).toHaveLength(1)
  })
})

describe('reading changes together', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('reads the Board once for a bulk change of a hundred Tickets', () => {
    const { client, invalidate, keys } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    invalidate.mockClear()
    for (let n = 1; n <= 100; n += 1) {
      handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: `t${String(n)}`, changeSeq: n, changeKind: 'ticket.trashed', ticketRevisionNo: 2 })
    }
    expect(invalidate).not.toHaveBeenCalled()
    vi.advanceTimersByTime(BATCH_MS)
    const board = keys().filter((candidate) => candidate === key(queryKeys.projectBoard('p')))
    expect(board).toHaveLength(1)
    expect(keys().filter((candidate) => candidate === key(queryKeys.projectSchedule('p')))).toHaveLength(1)
  })

  it('touches only the Ticket\'s own tabs for a comment, and not the Board', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 1, changeKind: 'ticket.commented', ticketRevisionNo: 1 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toContain(key(queryKeys.ticketComments('t1')))
    expect(keys()).not.toContain(key(queryKeys.projectBoard('p')))
    expect(keys()).not.toContain(key(queryKeys.all.ticket))
  })

  it('reads nothing again for the echo of what this tab read after its own write, and does read a later comment and change', async () => {
    const { client, invalidate, keys } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    for (const queryKey of [queryKeys.ticket('own-t1'), queryKeys.projectBoard('p')]) client.setQueryData(queryKey, 'held')
    noteWriteSent('own-w1')
    noteWriteSettled('own-w1')
    await refreshTicket(client, 'own-t1', 'p')
    invalidate.mockClear()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'own-t1', changeSeq: 1, changeKind: 'ticket.status_changed', ticketRevisionNo: 4, writeId: 'own-w1' })
    vi.advanceTimersByTime(BATCH_MS)
    const skipped = invalidate.mock.calls.flatMap(([filters]) => client.getQueryCache().findAll({ queryKey: filters?.queryKey }).filter((query) => filters?.predicate?.(query)))
    expect(skipped, 'the echo picks no query this tab read after the answer').toEqual([])
    invalidate.mockClear()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'own-t1', changeSeq: 2, changeKind: 'ticket.commented', ticketRevisionNo: 4 })
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'own-t1', changeSeq: 3, changeKind: 'ticket.status_changed', ticketRevisionNo: 5 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toContain(key(queryKeys.ticketComments('own-t1')))
    expect(keys()).toContain(key(queryKeys.projectBoard('p')))
  })

  // PFI-221 (221-A): a reorder keeps the Ticket's revision; nothing but a write's mark makes a frame an echo.
  it("reads another person's reorder of a Ticket this tab changed before", () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'reordered-t1', changeSeq: 1, changeKind: 'ticket.reordered', ticketRevisionNo: 5 })
    vi.advanceTimersByTime(BATCH_MS)
    expect(keys()).toContain(key(queryKeys.projectBoard('p')))
  })

  it('drops what it collected when the whole Project is read instead', () => {
    const { client, invalidate } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 1, changeKind: 'ticket.updated', ticketRevisionNo: 2 })
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p' })
    invalidate.mockClear()
    vi.advanceTimersByTime(BATCH_MS)
    expect(invalidate).not.toHaveBeenCalled()
  })
})

/** A Board the way a screen holds it: watched, answered by hand. */
function watchedBoard(client: ReturnType<typeof createQueryClient>) {
  const answers: Array<(board: object) => void> = []
  const observer = new QueryObserver(client, { queryKey: queryKeys.projectBoard('p'), queryFn: () => new Promise<object>((resolve) => answers.push(resolve)) })
  const stop = observer.subscribe(() => undefined)
  return { answers, stop }
}
const board = (changeSeq: number | undefined, more: object = {}) => ({ projectId: 'p', workflowVersion: 1, columns: [], changeSeq, ...more })

describe('PFI-325: reads when a Project is opened', () => {
  let sockets: FakeWebSocket[]
  beforeEach(() => {
    vi.useFakeTimers()
    sockets = installFakeWebSocket()
  })
  afterEach(() => {
    closeAllProjectLive()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  async function opened(seq: number | undefined, order: 'board first' | 'socket first') {
    const client = createQueryClient()
    const held = watchedBoard(client)
    const release = acquireProjectLive(client, 'p')
    await vi.advanceTimersByTimeAsync(1)
    const socket = sockets[0] as FakeWebSocket
    if (order === 'board first') held.answers[0]!(board(seq))
    await vi.advanceTimersByTimeAsync(0)
    socket.open()
    if (order === 'socket first') {
      // Nothing is said while the Board is being read.
      expect(socket.sent).toEqual([])
      held.answers[0]!(board(seq))
      await vi.advanceTimersByTimeAsync(0)
    }
    return { client, held, socket, done: () => { release(); held.stop() } }
  }

  for (const order of ['board first', 'socket first'] as const) {
    it(`asks from the number the Board says and reads the Board once (${order})`, async () => {
      const { held, socket, done } = await opened(5, order)
      expect(socket.sent).toEqual([{ v: 1, type: 'hello', afterChangeSeq: 5 }])
      socket.receive({ type: 'project.ready', projectId: 'p', headSeq: 5 })
      await vi.advanceTimersByTimeAsync(0)
      expect(held.answers).toHaveLength(1)
      done()
    })
  }

  it('stops waiting for the Board after ten seconds, and reads it once more only when its answer is older than the head', async () => {
    for (const [answered, reads] of [[7, 1], [6, 2]] as const) {
      sockets.length = 0
      const client = createQueryClient()
      const held = watchedBoard(client)
      const release = acquireProjectLive(client, 'p')
      await vi.advanceTimersByTimeAsync(1)
      const socket = sockets[0] as FakeWebSocket
      socket.open()
      await vi.advanceTimersByTimeAsync(BOARD_WAIT_MS)
      expect(socket.sent).toEqual([{ v: 1, type: 'hello', afterChangeSeq: 0 }])
      socket.receive({ type: 'project.ready', projectId: 'p', headSeq: 7 })
      held.answers[0]!(board(answered))
      await vi.advanceTimersByTimeAsync(0)
      expect(held.answers).toHaveLength(reads)
      release()
      held.stop()
      closeAllProjectLive()
    }
  })

  it('reads the Board again for a server that says no number, as before', async () => {
    const { held, socket, done } = await opened(undefined, 'socket first')
    expect(socket.sent).toEqual([{ v: 1, type: 'hello', afterChangeSeq: 0 }])
    socket.receive({ type: 'project.ready', projectId: 'p', headSeq: 5 })
    await vi.advanceTimersByTimeAsync(0)
    expect(held.answers).toHaveLength(2)
    done()
  })

  it('reads the Board on ready when it has Mirrors, or when a State has changed since its cards were read', async () => {
    const withMirror = createQueryClient()
    withMirror.setQueryData(queryKeys.projectWorkflow('p'), { version: 1 })
    const mirrored = watchedBoard(withMirror)
    mirrored.answers[0]!(board(5, { columns: [{ id: 'c', tickets: [], mirrors: [{}] }] }))
    await vi.advanceTimersByTimeAsync(0)
    const state = newSyncState()
    await helloFor(withMirror, 'p', state)
    handleProjectFrame(withMirror, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 5 })
    await vi.advanceTimersByTimeAsync(0)
    expect(mirrored.answers).toHaveLength(2)
    mirrored.stop()

    const renamed = createQueryClient()
    const workflow = new QueryObserver(renamed, { queryKey: queryKeys.projectWorkflow('p'), queryFn: () => Promise.resolve({ version: 2 }) })
    renamed.setQueryData(queryKeys.projectWorkflow('p'), { version: 1 })
    const stop = workflow.subscribe(() => undefined)
    const held = watchedBoard(renamed)
    held.answers[0]!(board(5))
    await vi.advanceTimersByTimeAsync(0)
    const second = newSyncState()
    await helloFor(renamed, 'p', second)
    handleProjectFrame(renamed, 'p', second, { type: 'project.ready', projectId: 'p', headSeq: 5 })
    await vi.advanceTimersByTimeAsync(0)
    expect(held.answers).toHaveLength(2)
    held.stop()
    stop()
  })

  it('takes a first number above 1 for a hole when the Project had no change at the ready', () => {
    const { client, keys, reset } = spy()
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 0 })
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 2, changeKind: 'ticket.created' })
    expect(keys()).toContain(key(queryKeys.projectLabels('p')))
  })

  it('reads nothing for changes while the tab is hidden, and the Board once when it is seen', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const client = createQueryClient()
    const held = watchedBoard(client)
    held.answers[0]!(board(5))
    await vi.advanceTimersByTimeAsync(0)
    const state = newSyncState()
    await helloFor(client, 'p', state)
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 5 })
    await vi.advanceTimersByTimeAsync(0)
    visibility.mockReturnValue('hidden')
    for (let seq = 6; seq < 26; seq += 1) handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: `t${seq}`, changeSeq: seq, changeKind: 'ticket.updated' })
    handleProjectFrame(client, 'p', state, { type: 'project.resync_required', projectId: 'p' })
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(held.answers).toHaveLength(1)
    expect(state.lastSeq).toBe(25)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(held.answers).toHaveLength(2)
    held.stop()
    visibility.mockRestore()
  })

  it('leaves the personal lists alone for a Ticket that is not on them', () => {
    const { client, keys, reset } = spy()
    client.setQueryData(queryKeys.favorites('w'), [{ targetId: 't9' }])
    client.setQueryData(queryKeys.later('w', 'ACTIVE'), [{ targetId: 't1' }])
    reset()
    void refreshTicketChanges(client, 'p', [{ ticketId: 't1', kind: 'ticket.updated' }])
    expect(keys()).not.toContain(key(queryKeys.all.favorites))
    expect(keys()).toContain(key(queryKeys.all.later))
    reset()
    void refreshTicketChanges(client, 'p', [{ ticketId: 't9', kind: 'ticket.updated' }])
    expect(keys()).toContain(key(queryKeys.all.favorites))
    expect(keys()).not.toContain(key(queryKeys.all.later))
  })
})

describe('PFI-325: a hidden tab, and a Board of an earlier visit', () => {
  let client: ReturnType<typeof createQueryClient>
  let stops: Array<() => void>
  let wire: Array<{ answer: () => void; fail: () => void }>
  let reads: string[]
  let server: Record<string, unknown>
  let visibility: { mockReturnValue: (value: DocumentVisibilityState) => unknown; mockRestore: () => void }
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const boardKey = queryKeys.projectBoard('p')
  const workflowKey = queryKeys.projectWorkflow('p')
  const at = (changeSeq: number, mark: string, workflowVersion = 1) => ({ projectId: 'p', changeSeq, mark, workflowVersion, columns: [] })
  const shown = () => (client.getQueryData(boardKey) as { mark: string }).mark
  const change = (seq: number) => ({ type: 'project.ticket.change', projectId: 'p', ticketId: 't', changeKind: 'ticket.updated', changeSeq: seq })
  const hide = () => visibility.mockReturnValue('hidden')
  const see = async () => {
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    await settle()
  }
  /** A query a screen holds: what it shows, answered by hand with what the server held when it was asked. */
  function watch(name: string, queryKey: readonly unknown[], data: unknown) {
    client.setQueryData(queryKey, data)
    const queryFn = () => {
      reads.push(name)
      const answered = server[name]
      return new Promise((resolve, reject) => wire.push({ answer: () => resolve(answered), fail: () => reject(new Error('down')) }))
    }
    stops.push(new QueryObserver(client, { queryKey, staleTime: Infinity, retry: false, refetchOnWindowFocus: false, queryFn }).subscribe(() => undefined))
  }
  async function drain() {
    for (let n = 0; wire.length > 0 && n < 20; n += 1) {
      wire.shift()!.answer()
      await settle()
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    client = createQueryClient()
    client.mount()
    stops = []
    wire = []
    reads = []
    server = {}
  })
  afterEach(() => {
    stops.forEach((stop) => stop())
    client.unmount()
    visibility.mockRestore()
    vi.useRealTimers()
  })

  for (const answered of ['while hidden', 'after the tab is seen'] as const) {
    for (const notice of ['a Ticket change', 'resync_required'] as const) {
      it(`does not lose ${notice} to a read asked for before the tab was hidden and answered ${answered}`, async () => {
        watch('board', boardKey, at(5, 'old'))
        const state = { ...newSyncState(), lastSeq: 5, connectedBefore: true }
        server.board = at(5, 'old')
        void client.refetchQueries({ queryKey: boardKey })
        await settle()
        hide()
        server.board = at(6, 'new')
        handleProjectFrame(client, 'p', state, notice === 'resync_required' ? { type: 'project.resync_required', projectId: 'p', changeSeq: 6 } : change(6))
        await vi.advanceTimersByTimeAsync(BATCH_MS)
        if (answered === 'while hidden') await drain()
        await see()
        await drain()
        expect(shown()).toBe('new')
        expect(reads).toHaveLength(2)
      })
    }
  }

  it('takes frames that come twice, out of order or not at all while hidden with no read, and ends on one read of what the server holds', async () => {
    watch('board', boardKey, at(5, 'old'))
    const state = { ...newSyncState(), lastSeq: 5, connectedBefore: true }
    hide()
    server.board = at(10, 'new')
    for (const seq of [6, 6, 7, 6, 10, 8]) handleProjectFrame(client, 'p', state, change(seq))
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(reads).toHaveLength(0)
    await see()
    await drain()
    expect(shown()).toBe('new')
    expect(reads).toEqual(['board'])
  })

  it('reads a Board of an earlier visit once at the first ready, though the feed shows nothing new (a Sprint renamed since)', async () => {
    watch('board', boardKey, at(5, 'old name'))
    server.board = at(5, 'new name')
    const state = visitSyncState(client, 'p')
    expect(await helloFor(client, 'p', state)).toMatchObject({ afterChangeSeq: 5 })
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 5 })
    await settle()
    await drain()
    expect(reads).toEqual(['board'])
    expect(shown()).toBe('new name')
  })

  for (const hidden of [false, true]) {
    it(`reads the Board when a State was renamed while the ${hidden ? 'hidden' : 'visible'} tab was disconnected`, async () => {
      watch('board', boardKey, at(5, 'old', 1))
      watch('workflow', workflowKey, { version: 1 })
      server = { board: at(5, 'new', 2), workflow: { version: 2 } }
      const state = { ...newSyncState(), lastSeq: 5, connectedBefore: true }
      await helloFor(client, 'p', state)
      if (hidden) hide()
      handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 5 })
      await settle()
      await drain()
      if (hidden) expect(reads).toEqual([])
      await see()
      await drain()
      expect(shown()).toBe('new')
      expect(reads.filter((name) => name === 'board')).toHaveLength(1)
    })
  }

  it('compares the workflow versions once a failed read of the workflow has worked', async () => {
    watch('board', boardKey, at(5, 'old', 1))
    watch('workflow', workflowKey, { version: 1 })
    server = { board: at(5, 'new', 2), workflow: { version: 2 } }
    const state = { ...newSyncState(), lastSeq: 5, connectedBefore: true }
    await helloFor(client, 'p', state)
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 5 })
    await settle()
    wire.shift()!.fail()
    await settle()
    expect(reads).toEqual(['workflow'])
    void client.refetchQueries({ queryKey: workflowKey })
    await settle()
    await drain()
    expect(shown()).toBe('new')
  })
})
