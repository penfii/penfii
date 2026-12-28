// @vitest-environment jsdom
import { QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../data/queryKeys'
import { FakeWebSocket, installFakeWebSocket } from '../../test/fakeWebSocket'
import { acquireProjectLive, closeAllProjectLive } from './live'
import { clearProjectGone } from './projectGone'
import { noteWriteSent, noteWriteSettled } from '../../data/ownWrites'
import { refreshTicket } from './refresh'
import { BATCH_MS, handleProjectFrame, helloFor, newSyncState } from './projectSync'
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
    expect(helloFor(state)).toEqual({ v: 1, type: 'hello', afterChangeSeq: 0 })
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    expect(keys()).toEqual([
      key(queryKeys.projectBoard('p')),
      key(queryKeys.projectPlanning('p')),
      key(queryKeys.projectSchedule('p')),
      key(queryKeys.projectCalendar('p')),
      key(queryKeys.projectWorkflow('p')),
      // PFI-212: the counts of the Project page come from here, and it may be shown from the cache.
      key(queryKeys.projectStatusSummary('p')),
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
    helloFor(state)
    handleProjectFrame(later.client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 7 })
    expect(later.keys()).toEqual([])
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
    helloFor(state)
    reset()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 4 })
    expect(keys()).toContain(key(queryKeys.projectCalendar('p')))

    const behind = newSyncState()
    handleProjectFrame(client, 'p', behind, { type: 'project.ready', projectId: 'p', headSeq: 10 })
    helloFor(behind)
    reset()
    handleProjectFrame(client, 'p', behind, { type: 'project.ready', projectId: 'p', headSeq: 6 })
    expect(keys()).toContain(key(queryKeys.projectCalendar('p')))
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
    expect(keys()).not.toContain(key(queryKeys.projectCalendar('p')))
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
