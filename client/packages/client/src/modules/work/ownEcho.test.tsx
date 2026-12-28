// @vitest-environment jsdom
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act, cleanup, createEvent, fireEvent, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../data/queryKeys'
import { fixtureBoard, fixtureWorkflow, fixtureTicket as ticket } from './testFixtures'

const api = vi.hoisted(() => ({
  updateTicket: vi.fn(), getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(),
  getProjectLabels: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), moveTicket: vi.fn(), getProjectViews: vi.fn(),
  getProjectPlanning: vi.fn(), assignSprint: vi.fn(), getProjectWorkflow: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { noteWriteSent, noteWriteSettled, invalidateNoted, refreshOwn } from '../../data/ownWrites'
import { BATCH_MS, handleProjectFrame, newSyncState } from './projectSync'
import { useTicketEditor } from './useTicketEditor'
import { Work } from './Work'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, setViewport } from '../../test/viewport'

const change = (changeSeq: number, ticketId: string, changeKind: string, writeId?: string) =>
  ({ type: 'project.ticket.change', projectId: 'p', ticketId, changeSeq, changeKind, ticketRevisionNo: 2, ...(writeId ? { writeId } : {}) })

const summaryKey = queryKeys.projectStatusSummary('p')
const boardKey = queryKeys.projectBoard('p')

/** A query on screen that answers at once and counts its reads. */
function counted(client: QueryClient, queryKey: readonly unknown[]) {
  const read = vi.fn(() => Promise.resolve(read.mock.calls.length))
  const stop = new QueryObserver(client, { queryKey, queryFn: read }).subscribe(() => undefined)
  return { reads: () => read.mock.calls.length, stop }
}

describe('a command on a Ticket this tab has just edited', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  // None of these raises the Ticket's revision, so its echo carries the number the edit was answered with.
  it.each([
    'ticket.trashed', 'ticket.restored_from_trash', 'ticket.archived', 'ticket.unarchived',
    'ticket.reordered', 'ticket.sprint_changed', 'ticket.milestones_changed', 'ticket.dependency_added',
  ])('%s: its echo reads what the screen did not', async (kind) => {
    const client = new QueryClient()
    const id = `edited-${kind}`
    const summary = counted(client, summaryKey)
    const board = counted(client, boardKey)
    await vi.advanceTimersByTimeAsync(0)
    api.updateTicket.mockResolvedValue(ticket({ id, revisionNo: 2 }))
    const { result } = renderHook(() => useTicketEditor(ticket({ id, revisionNo: 1 })), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
    await act(async () => {
      await result.current.save({ title: 'New title' })
      await vi.advanceTimersByTimeAsync(0)
    })
    noteWriteSent(`command-${kind}`)
    noteWriteSettled(`command-${kind}`)
    await act(async () => { await refreshOwn(client, [boardKey]) })
    const before = [summary.reads(), board.reads()]
    handleProjectFrame(client, 'p', newSyncState(), change(1, id, kind, `command-${kind}`))
    await act(async () => { await vi.advanceTimersByTimeAsync(BATCH_MS) })
    expect([summary.reads() - before[0]!, board.reads() - before[1]!]).toEqual([1, 0])
    summary.stop()
    board.stop()
  })
})

describe('a write that got no answer', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function trashedSummary(client: QueryClient) {
    let server = 1
    let reads = 0
    const stop = new QueryObserver(client, { queryKey: summaryKey, queryFn: () => { reads += 1; return Promise.resolve(server) } }).subscribe(() => undefined)
    return { commit: () => { server = 2 }, reads: () => reads, stop }
  }
  const frame = (client: QueryClient, writeId: string) => handleProjectFrame(client, 'p', newSyncState(), change(1, 't', 'ticket.trashed', writeId))

  it('is read like anybody\'s when the server commits it after the screen read, and its frame comes then', async () => {
    const client = new QueryClient()
    const summary = trashedSummary(client)
    await vi.advanceTimersByTimeAsync(0)
    noteWriteSent('lost-late')
    noteWriteSettled('lost-late', false)
    // What the screen reads after the failure is from before the commit.
    await refreshOwn(client, [summaryKey])
    summary.commit()
    frame(client, 'lost-late')
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(client.getQueryData(summaryKey)).toBe(2)
    summary.stop()
  })

  it('is not skipped when its frame was waiting for the answer', async () => {
    const client = new QueryClient()
    const summary = trashedSummary(client)
    await vi.advanceTimersByTimeAsync(0)
    noteWriteSent('lost-early')
    frame(client, 'lost-early')
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(summary.reads(), 'held').toBe(1)
    noteWriteSettled('lost-early', false)
    await refreshOwn(client, [summaryKey])
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(summary.reads(), 'the screen\'s read, and the frame\'s').toBe(3)
    summary.stop()
  })
})

/** Every order of the items. */
function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]]
  return items.flatMap((item, at) => orders([...items.slice(0, at), ...items.slice(at + 1)]).map((rest) => [item, ...rest]))
}

describe('whatever order answers, frames and other reads come in', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const events = ['answer1', 'answer2', 'frame1', 'frame2', 'other', 'reread'] as const

  it.each([[true, true], [true, false], [false, true], [false, false]])(
    'no query is left with a value from before a change (frames read at once: %s, reads answered at once: %s)',
    async (flush, answerReads) => {
      let run = 0
      for (const order of orders(events)) {
        run += 1
        const client = new QueryClient()
        let server = 0
        let wire: Array<() => void> = []
        const watch = (queryKey: readonly unknown[]) => new QueryObserver(client, {
          queryKey, retry: false, queryFn: () => { const holds = server; return new Promise<number>((resolve) => wire.push(() => resolve(holds))) },
        }).subscribe(() => undefined)
        // The screen that writes reads the Board itself; the counts are left to the frames.
        const stops = [watch(boardKey), watch(summaryKey)]
        const deliver = async () => {
          while (wire.length > 0) {
            const due = wire
            wire = []
            for (const answer of due) answer()
            await vi.advanceTimersByTimeAsync(0)
          }
        }
        await deliver()
        const state = newSyncState()
        const writeId = (n: string) => `p-${String(flush)}-${String(answerReads)}-${String(run)}-${n}`
        noteWriteSent(writeId('1'))
        noteWriteSent(writeId('2'))
        const committed = new Set<string>()
        const commit = (n: string) => { if (!committed.has(n)) { committed.add(n); server += 1 } }
        let seq = 0
        for (const event of order) {
          const n = event.slice(-1)
          if (event.startsWith('answer')) {
            commit(n)
            noteWriteSettled(writeId(n))
            void refreshOwn(client, [boardKey])
          } else if (event.startsWith('frame')) {
            commit(n)
            handleProjectFrame(client, 'p', state, change(++seq, `t${n}`, 'ticket.updated', writeId(n)))
          } else if (event === 'other') {
            server += 1
            handleProjectFrame(client, 'p', state, change(++seq, 'theirs', 'ticket.updated'))
          } else {
            void invalidateNoted(client, boardKey)
            void invalidateNoted(client, summaryKey)
          }
          await vi.advanceTimersByTimeAsync(flush ? BATCH_MS : 0)
          if (answerReads) await deliver()
        }
        await vi.advanceTimersByTimeAsync(BATCH_MS)
        await deliver()
        const shown = [client.getQueryData(boardKey), client.getQueryData(summaryKey)]
        expect(shown, order.join(' ')).toEqual([server, server])
        for (const stop of stops) stop()
      }
      expect(run).toBe(720)
    },
  )
})

describe('a card dropped into a Sprint column on the Board', () => {
  beforeEach(() => {
    setViewport(DESKTOP)
    localStorage.setItem('penfii.locale', 'en-US')
    Object.values(api).forEach((fn) => fn.mockReset())
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
    for (const list of [api.getProjectLabels, api.getProjectMembers, api.getProjectTicketTypes, api.getProjectViews, api.getFavorites, api.getLater]) list.mockResolvedValue([])
    api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
    api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [{ id: 's1', name: 'Sprint 1', state: 'ACTIVE' }], milestones: [] })
    api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
    api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket({ id: 'a', key: 'PFI-001', title: 'API login' })]))
  })
  afterEach(cleanup)

  it('reads the lists and the Board once for its two writes, though the first echo comes between them', async () => {
    let assigned: () => void = () => undefined
    let moved: () => void = () => undefined
    const write = (writeId: string, keep: (answer: () => void) => void) => () => {
      noteWriteSent(writeId)
      return new Promise((resolve) => keep(() => { noteWriteSettled(writeId); resolve({ revisionNo: 1 }) }))
    }
    api.assignSprint.mockImplementation(write('sprint-write', (answer) => { assigned = answer }))
    api.moveTicket.mockImplementation(write('place-write', (answer) => { moved = answer }))
    const { client } = renderWithProviders(<Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} />, {
      route: '/w/w/projects/p/work?layout=board&d=1&group=SPRINT',
      path: '/w/:workspaceId/projects/:projectId/work',
    })
    const sprint = await screen.findByRole('region', { name: 'Sprint 1' })
    const card = (await screen.findByRole('button', { name: 'Open PFI-001' })).closest('article')!
    let summaryReads = 0
    const stop = new QueryObserver(client, { queryKey: summaryKey, queryFn: () => Promise.resolve(++summaryReads) }).subscribe(() => undefined)
    await vi.waitFor(() => expect(summaryReads).toBe(1))
    const boardReads = api.getProjectBoard.mock.calls.length
    const data = new Map<string, string>()
    const dataTransfer = { get types() { return [...data.keys()] }, setData: (type: string, value: string) => void data.set(type, value), getData: (type: string) => data.get(type) ?? '', effectAllowed: 'all', dropEffect: 'none' }
    for (const [type, target] of [['dragStart', card], ['dragOver', sprint], ['drop', sprint]] as const) fireEvent(target, createEvent[type](target, { dataTransfer }))
    await vi.waitFor(() => expect(api.assignSprint).toHaveBeenCalled())

    const state = newSyncState()
    await act(async () => assigned())
    handleProjectFrame(client, 'p', state, change(1, 'a', 'ticket.sprint_changed', 'sprint-write'))
    await vi.waitFor(() => expect(api.moveTicket).toHaveBeenCalled())
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 20)) })
    expect(summaryReads, 'the first echo waits for the second write').toBe(1)
    await act(async () => moved())
    handleProjectFrame(client, 'p', state, change(2, 'a', 'ticket.reordered', 'place-write'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, BATCH_MS + 20)) })
    expect(summaryReads).toBe(2)
    expect(api.getProjectBoard.mock.calls.length - boardReads).toBe(1)
    stop()
  })
})
