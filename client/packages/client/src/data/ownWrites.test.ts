// @vitest-environment jsdom
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from './queryKeys'
import { afterOwnWrite, noteWriteSent, noteWriteSettled, refreshOwn } from './ownWrites'
import { BATCH_MS, handleProjectFrame, newSyncState } from '../modules/work/projectSync'

/** A query on screen whose reads stay on the wire until answered: what started, and which were cancelled. */
function onScreen(client: QueryClient, queryKey: readonly unknown[], fail = false) {
  const signals: AbortSignal[] = []
  const answers: Array<() => void> = []
  // The reads differ by what the test lets happen, not by the key: the key is the screen's own.
  const queryFn = ({ signal }: { signal: AbortSignal }) => {
    signals.push(signal)
    return new Promise((resolve, reject) => answers.push(() => (fail && signals.length > 1 ? reject(new Error('down')) : resolve(signals.length))))
  }
  const observer = new QueryObserver(client, { queryKey, retry: false, queryFn })
  const stop = observer.subscribe(() => undefined)
  return {
    reads: () => signals.length,
    cancelled: () => signals.filter((signal) => signal.aborted).length,
    answerAll: async () => {
      for (const answer of answers.splice(0)) answer()
      await vi.advanceTimersByTimeAsync(0)
    },
    stop,
  }
}

async function ready(client: QueryClient, ...screens: Array<ReturnType<typeof onScreen>>) {
  for (const screen of screens) await screen.answerAll()
  const state = newSyncState()
  handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 1 })
  for (const screen of screens) await screen.answerAll()
  return state
}

const resync = (writeId?: string) => ({ type: 'project.resync_required', projectId: 'p', ...(writeId ? { writeId } : {}) })

describe("the Project socket's echo of this tab's own writes", () => {
  // The registry is the module's: every test uses marks of its own, and its clock only moves forward, so what an
  // earlier test read is always older than a later test's answer.
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('without a mark, the frame cancels the read the screen started after its write and reads again (the defect)', async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const state = await ready(client, planning)
    const before = planning.reads()
    void refreshOwn(client, [queryKeys.projectPlanning('p')]).catch(() => undefined)
    handleProjectFrame(client, 'p', state, resync())
    expect(planning.cancelled()).toBe(1)
    expect(planning.reads()).toBe(before + 2)
    planning.stop()
  })

  it("leaves alone what the screen read again after the answer, and reads everything else of the Project", async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const schedule = onScreen(client, queryKeys.projectSchedule('p'))
    const state = await ready(client, planning, schedule)
    const [p0, s0] = [planning.reads(), schedule.reads()]
    noteWriteSent('w1')
    noteWriteSettled('w1')
    void refreshOwn(client, [queryKeys.projectPlanning('p')])
    handleProjectFrame(client, 'p', state, resync('w1'))
    await vi.advanceTimersByTimeAsync(0)
    expect(planning.reads(), 'one read: the screen\'s own').toBe(p0 + 1)
    expect(planning.cancelled()).toBe(0)
    expect(schedule.reads(), 'what the screen did not read is read').toBe(s0 + 1)
    expect(state.rebaseline).toBe(true)
    planning.stop()
    schedule.stop()
  })

  it('holds a frame that comes before the answer until the screen has started its own read', async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const schedule = onScreen(client, queryKeys.projectSchedule('p'))
    const state = await ready(client, planning, schedule)
    const [p0, s0] = [planning.reads(), schedule.reads()]
    let answer: () => void = () => undefined
    const command = afterOwnWrite(client, [queryKeys.projectPlanning('p')], async () => {
      noteWriteSent('w2')
      await new Promise<void>((resolve) => { answer = resolve })
      noteWriteSettled('w2')
    })
    // The socket is faster than the answer.
    handleProjectFrame(client, 'p', state, resync('w2'))
    expect(planning.reads()).toBe(p0)
    expect(schedule.reads(), 'nothing is read before the answer').toBe(s0)
    answer()
    await vi.advanceTimersByTimeAsync(0)
    await planning.answerAll()
    await schedule.answerAll()
    await command
    expect(planning.reads()).toBe(p0 + 1)
    expect(planning.cancelled()).toBe(0)
    expect(schedule.reads()).toBe(s0 + 1)
    planning.stop()
    schedule.stop()
  })

  it('holds the frames of every write of a command until its read has started', async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const state = await ready(client, planning)
    const p0 = planning.reads()
    let second: () => void = () => undefined
    const command = afterOwnWrite(client, [queryKeys.projectPlanning('p')], async () => {
      noteWriteSent('first')
      noteWriteSettled('first')
      noteWriteSent('second')
      await new Promise<void>((resolve) => { second = resolve })
      noteWriteSettled('second')
    })
    handleProjectFrame(client, 'p', state, resync('first'))
    await vi.advanceTimersByTimeAsync(0)
    expect(planning.reads(), 'the first write is answered, the command is still running').toBe(p0)
    second()
    await vi.advanceTimersByTimeAsync(0)
    handleProjectFrame(client, 'p', state, resync('second'))
    await planning.answerAll()
    await command
    expect(planning.reads()).toBe(p0 + 1)
    expect(planning.cancelled()).toBe(0)
    planning.stop()
  })

  it("reads as always for another tab's or another person's write (a mark this tab never made)", async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const state = await ready(client, planning)
    const p0 = planning.reads()
    noteWriteSent('mine')
    noteWriteSettled('mine')
    void refreshOwn(client, [queryKeys.projectPlanning('p')])
    handleProjectFrame(client, 'p', state, resync('somebody-else'))
    expect(planning.reads()).toBe(p0 + 2)
    expect(planning.cancelled()).toBe(1)
    planning.stop()
  })

  it("reads again what the screen read before its write was answered: that read may not hold the change", async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const state = await ready(client, planning)
    const p0 = planning.reads()
    noteWriteSent('w3')
    void refreshOwn(client, [queryKeys.projectPlanning('p')])
    noteWriteSettled('w3')
    handleProjectFrame(client, 'p', state, resync('w3'))
    expect(planning.reads()).toBe(p0 + 2)
    planning.stop()
  })

  it('reads again a query whose own read failed', async () => {
    const client = new QueryClient()
    const planning = onScreen(client, queryKeys.projectPlanning('p'), true)
    const state = await ready(client, planning)
    noteWriteSent('w4')
    noteWriteSettled('w4')
    void refreshOwn(client, [queryKeys.projectPlanning('p')]).catch(() => undefined)
    await planning.answerAll()
    const p1 = planning.reads()
    handleProjectFrame(client, 'p', state, resync('w4'))
    expect(planning.reads()).toBe(p1 + 1)
    planning.stop()
  })

  it("batches the Ticket changes of one write and leaves alone what the screen read again after it", async () => {
    const client = new QueryClient()
    const board = onScreen(client, queryKeys.projectBoard('p'))
    const schedule = onScreen(client, queryKeys.projectSchedule('p'))
    const state = await ready(client, board, schedule)
    const [b0, s0] = [board.reads(), schedule.reads()]
    noteWriteSent('bulk')
    noteWriteSettled('bulk')
    void refreshOwn(client, [queryKeys.projectBoard('p')])
    for (const [index, ticketId] of ['t1', 't2', 't3'].entries()) {
      handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId, changeSeq: 2 + index, changeKind: 'ticket.updated', ticketRevisionNo: 2, writeId: 'bulk' })
    }
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(board.reads()).toBe(b0 + 1)
    expect(board.cancelled()).toBe(0)
    expect(schedule.reads(), 'read once for the three').toBe(s0 + 1)
    expect(state.lastSeq).toBe(4)
    board.stop()
    schedule.stop()
  })

  it("reads a batch once when it holds this tab's change and somebody else's: a second read would cancel the first", async () => {
    const client = new QueryClient()
    const board = onScreen(client, queryKeys.projectBoard('p'))
    const planning = onScreen(client, queryKeys.projectPlanning('p'))
    const state = await ready(client, board, planning)
    const [b0, p0] = [board.reads(), planning.reads()]
    noteWriteSent('mixed')
    noteWriteSettled('mixed')
    void refreshOwn(client, [queryKeys.projectBoard('p')])
    await board.answerAll()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't1', changeSeq: 2, changeKind: 'ticket.updated', ticketRevisionNo: 2, writeId: 'mixed' })
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't2', changeSeq: 3, changeKind: 'ticket.created', ticketRevisionNo: 1 })
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(board.reads(), "the screen's own read, and one for the other change").toBe(b0 + 2)
    expect(planning.reads()).toBe(p0 + 1)
    expect(board.cancelled() + planning.cancelled()).toBe(0)
    board.stop()
    planning.stop()
  })

  it("leaves alone a read that another frame started after the answer", async () => {
    const client = new QueryClient()
    const board = onScreen(client, queryKeys.projectBoard('p'))
    const state = await ready(client, board)
    const b0 = board.reads()
    noteWriteSent('later')
    noteWriteSettled('later')
    // Somebody else's change is read first; it started after this tab's answer, so it holds this tab's change too.
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 't3', changeSeq: 2, changeKind: 'ticket.created', ticketRevisionNo: 1 })
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    handleProjectFrame(client, 'p', state, resync('later'))
    expect(board.reads()).toBe(b0 + 1)
    expect(board.cancelled()).toBe(0)
    board.stop()
  })

  it("in a batch with somebody else's change, still leaves alone this tab's own Ticket reads that change does not touch", async () => {
    const client = new QueryClient()
    const detail = onScreen(client, queryKeys.ticket('mine'))
    const board = onScreen(client, queryKeys.projectBoard('p'))
    const state = await ready(client, detail, board)
    const [d0, b0] = [detail.reads(), board.reads()]
    noteWriteSent('title')
    noteWriteSettled('title')
    void refreshOwn(client, [queryKeys.ticket('mine'), queryKeys.projectBoard('p')])
    await detail.answerAll()
    await board.answerAll()
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'mine', changeSeq: 2, changeKind: 'ticket.updated', ticketRevisionNo: 2, writeId: 'title' })
    handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'theirs', changeSeq: 3, changeKind: 'ticket.created', ticketRevisionNo: 1 })
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(detail.reads(), 'read once, after the answer').toBe(d0 + 1)
    expect(board.reads(), 'the new Ticket is on the Board: read for it').toBe(b0 + 2)
    detail.stop()
    board.stop()
  })
})
