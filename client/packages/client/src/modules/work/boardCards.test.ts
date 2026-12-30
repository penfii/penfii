import { type QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoardCards, BoardTicket, ProjectBoard } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getProjectBoard: vi.fn(), getProjectBoardCards: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { queryKeys } from '../../data/queryKeys'
import { applyBoardChanges, changedCards, refreshTicketCard, withBoardCards } from './boardCards'
import { noteWriteSent, noteWriteSettled, refreshOwn } from '../../data/ownWrites'
import { BATCH_MS, handleProjectFrame, newSyncState } from './projectSync'
import { holdBoardRefresh, refreshProject, refreshTicket, refreshTicketChanges } from './refresh'
import { createQueryClient } from '../../data/queryClient'

// PFI-221: a Board that takes single cards ends as a read of the whole Board would, in whatever order the answers come.

const STATES = ['todo', 'doing']
const card = (id: string, statusId: string, more: Partial<BoardTicket> = {}) => ({ id, statusId, title: id, parentId: null, ...more }) as BoardTicket
const boardOf = (...cards: BoardTicket[]): ProjectBoard => ({
  projectId: 'p', workflowVersion: 1, canEdit: true, canManageWorkflow: false, states: [],
  columns: STATES.map((state) => {
    const tickets = cards.filter((item) => item.statusId === state)
    return { id: state, name: state, category: 'NOT_STARTED', position: 0, stateId: state, stateIds: [state], ticketCount: tickets.length, wipLimit: null, tickets }
  }),
})

/** What the cards route answers from a Board the server holds. */
function cardsOf(board: ProjectBoard, ids: string[]): BoardCards {
  const found = board.columns.flatMap((column) => column.tickets.map((ticket, at) => ({ id: ticket.id, ticket, afterId: column.tickets[at - 1]?.id ?? null }))).filter((item) => ids.includes(item.id))
  const absent = ids.filter((id) => !found.some((item) => item.id === id)).map((id) => ({ id, ticket: null, afterId: null }))
  return { projectId: 'p', workflowVersion: board.workflowVersion, cards: [...found, ...absent] }
}

let server: ProjectBoard
/** Requests on the wire, each answered with what the server held when it was sent. */
let wire: Array<{ kind: 'board' | 'cards'; answer: () => void }>
let client: QueryClient
let stop: () => void

const key = queryKeys.projectBoard('p')
const held = () => client.getQueryData<ProjectBoard>(key)
const settle = () => vi.advanceTimersByTimeAsync(0)
const kinds = () => wire.map((item) => item.kind)
async function answer(at = 0): Promise<void> {
  wire.splice(at, 1)[0]!.answer()
  await settle()
}
/** Answers whatever is on the wire until nothing is; `latestFirst` turns the order round. */
async function drain(latestFirst = false): Promise<void> {
  for (let n = 0; wire.length > 0 && n < 20; n += 1) await answer(latestFirst ? wire.length - 1 : 0)
  expect(wire).toHaveLength(0)
}

function watch(initial: ProjectBoard | undefined): void {
  if (initial) client.setQueryData(key, initial)
  const observer = new QueryObserver(client, { queryKey: key, queryFn: () => api.getProjectBoard('p') as Promise<ProjectBoard>, staleTime: Infinity })
  stop = observer.subscribe(() => undefined)
}

const start = boardOf(card('a', 'todo'), card('b', 'todo'), card('c', 'doing'))

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', globalThis)
  client = createQueryClient()
  server = start
  wire = []
  stop = () => undefined
  api.getProjectBoard.mockReset().mockImplementation(() => {
    const at = server
    return new Promise((resolve) => wire.push({ kind: 'board', answer: () => resolve(at) }))
  })
  api.getProjectBoardCards.mockReset().mockImplementation((_project: string, ids: string[]) => {
    const at = server
    return new Promise((resolve) => wire.push({ kind: 'cards', answer: () => resolve(cardsOf(at, ids)) }))
  })
})
afterEach(() => {
  stop()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('putting cards into a Board', () => {
  it('adds, moves, reorders and removes, and counts the columns again', () => {
    const after = boardOf(card('b', 'todo', { title: 'B' }), card('a', 'todo'), card('new', 'doing'), card('c', 'doing'))
    expect(withBoardCards(start, cardsOf(after, ['a', 'b', 'new']))).toEqual(after)
    const gone = boardOf(card('a', 'todo'), card('c', 'doing'))
    expect(withBoardCards(start, cardsOf(gone, ['b']))).toEqual(gone)
  })

  it('refuses what does not fit: another workflow, an unknown State, a card above that is not held, a Mirror', () => {
    const answer = cardsOf(start, ['b'])
    expect(withBoardCards(start, { ...answer, workflowVersion: 2 })).toBeNull()
    expect(withBoardCards(start, { ...answer, cards: [{ id: 'b', ticket: card('b', 'review'), afterId: null }] })).toBeNull()
    expect(withBoardCards(start, { ...answer, cards: [{ id: 'b', ticket: card('b', 'todo'), afterId: 'c' }] })).toBeNull()
    const mirrored = { ...start, columns: start.columns.map((column) => ({ ...column, mirrors: [{ ticket: card('m', 'x', { dependencies: { blockedBy: 1, openBlockers: 1, blocks: 0 } }) }] })) } as unknown as ProjectBoard
    expect(withBoardCards(mirrored, answer)).toBeNull()
  })

  it('reads single cards only for changes the route answers in full', () => {
    const change = (kind: string, ticketId = 'a', writeId?: string) => ({ ticketId, kind, writeId })
    expect(changedCards([change('ticket.reordered'), change('ticket.commented', 'b'), change('ticket.created', 'c')])).toEqual(['a', 'c'])
    for (const kind of ['ticket.dependency_removed', 'ticket.moved_out', 'ticket.mirror_added', 'ticket.project_moved']) expect(changedCards([change(kind)]), kind).toBeNull()
    expect(changedCards([change('ticket.updated', 'a', 'mine')])).toBeNull()
    expect(changedCards(Array.from({ length: 21 }, (_, n) => change('ticket.updated', `t${n}`)))).toBeNull()
  })

  it('asks about the parent a Ticket may have left and the children that name it', async () => {
    watch(boardOf(card('epic', 'todo'), card('task', 'todo', { parentId: 'epic' }), card('sub', 'todo', { parentId: 'task' })))
    applyBoardChanges(client, 'p', ['task'])
    expect(api.getProjectBoardCards).toHaveBeenCalledWith('p', expect.arrayContaining(['task', 'epic', 'sub']))
  })
})

describe.each([['in the order sent', false], ['the latest first', true]])('answers come %s', (_name, latestFirst) => {
  it('(a) the whole Board is asked for while cards are on the way', async () => {
    watch(start)
    server = boardOf(card('b', 'todo'), card('a', 'todo'), card('c', 'doing'))
    applyBoardChanges(client, 'p', ['a'])
    server = boardOf(card('b', 'todo'), card('c', 'doing'), card('a', 'doing'))
    void refreshProject(client, 'p')
    await settle()
    await drain(latestFirst)
    expect(held()).toEqual(server)
  })

  it('(a) a whole read sent before the change is still on the way when the change arrives', async () => {
    watch(start)
    void client.refetchQueries({ queryKey: key })
    server = boardOf(card('a', 'todo'), card('c', 'doing'))
    applyBoardChanges(client, 'p', ['b'])
    await settle()
    await drain(latestFirst)
    expect(held()).toEqual(server)
    expect(api.getProjectBoardCards).not.toHaveBeenCalled()
  })

  it('(b) the same Ticket changes again while its card is on the way', async () => {
    watch(start)
    server = boardOf(card('b', 'todo'), card('a', 'todo'), card('c', 'doing'))
    applyBoardChanges(client, 'p', ['a'])
    server = boardOf(card('b', 'todo'), card('c', 'doing'), card('a', 'doing'))
    applyBoardChanges(client, 'p', ['a'])
    // One at a time: the second read is not sent before the first is in.
    expect(kinds()).toEqual(['cards'])
    await drain(latestFirst)
    expect(held()).toEqual(server)
    expect(api.getProjectBoard).not.toHaveBeenCalled()
  })

  it('(c) a card move fails while another Ticket changes', async () => {
    for (const changeFirst of [true, false]) {
      client = createQueryClient()
      server = start
      watch(start)
      const changed = boardOf(card('a', 'todo'), card('b', 'todo', { title: 'B' }), card('c', 'doing'))
      if (changeFirst) {
        server = changed
        applyBoardChanges(client, 'p', ['b'])
      }
      const release = holdBoardRefresh(client, 'p')
      client.setQueryData(key, boardOf(card('b', 'todo'), card('a', 'doing'), card('c', 'doing')))
      if (!changeFirst) {
        server = changed
        applyBoardChanges(client, 'p', ['b'])
        await settle()
        // No card lands on the move shown on screen.
        expect(held()?.columns[1]!.tickets.map((item) => item.id)).toEqual(['a', 'c'])
        expect(wire).toHaveLength(0)
      }
      // What Board.tsx does when the server refuses the move.
      client.setQueryData(key, start)
      release(false)
      void refreshTicket(client, 'a', 'p')
      await settle()
      await drain(latestFirst)
      expect(held()).toEqual(changed)
      stop()
    }
  })

  it('(d) a change reaches a Board that is marked stale or off screen', async () => {
    watch(start)
    stop()
    await client.invalidateQueries({ queryKey: key })
    server = boardOf(card('a', 'todo'), card('c', 'doing'))
    applyBoardChanges(client, 'p', ['b'])
    await settle()
    expect(wire).toHaveLength(0)
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    watch(undefined)
    await settle()
    await drain(latestFirst)
    expect(held()).toEqual(server)
  })

  it('(d) a change reaches a Board on screen that is marked stale', async () => {
    watch(start)
    await client.invalidateQueries({ queryKey: key, refetchType: 'none' })
    server = boardOf(card('a', 'todo'), card('c', 'doing'))
    applyBoardChanges(client, 'p', ['b'])
    await settle()
    await drain(latestFirst)
    expect(held()).toEqual(server)
    expect(api.getProjectBoardCards).not.toHaveBeenCalled()
  })

  it('(e) a change arrives while the first read is on the way', async () => {
    watch(undefined)
    server = boardOf(card('a', 'todo'), card('c', 'doing'))
    applyBoardChanges(client, 'p', ['b'])
    await settle()
    await drain(latestFirst)
    expect(held()).toEqual(server)
  })

  it('(e) a change and the socket’s first ready arrive while the first read is on the way', async () => {
    watch(undefined)
    server = boardOf(card('a', 'todo'), card('c', 'doing'))
    const state = newSyncState()
    handleProjectFrame(client, 'p', state, { type: 'project.ready', projectId: 'p', headSeq: 1 })
    applyBoardChanges(client, 'p', ['b'])
    await settle()
    await drain(latestFirst)
    expect(held()).toEqual(server)
    expect(api.getProjectBoardCards).not.toHaveBeenCalled()
  })
})

it('a change frame of another session brings its card, and no read of the Board', async () => {
  watch(start)
  const state = newSyncState()
  server = boardOf(card('b', 'todo'), card('a', 'todo'), card('c', 'doing'))
  handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'a', changeKind: 'ticket.reordered', ticketRevisionNo: 5, changeSeq: 1 })
  await vi.advanceTimersByTimeAsync(BATCH_MS)
  expect(kinds()).toEqual(['cards'])
  await drain()
  expect(held()).toEqual(server)
})

// Whether a teammate's change lands in the same batch as the echo of this tab's write is a matter of milliseconds.
it.each([['has read the Board since', true], ['has not read the Board', false]])('a change in one batch with the echo of this tab’s write, which %s', async (_name, readSince) => {
  watch(start)
  noteWriteSent(`w-${String(readSince)}`)
  noteWriteSettled(`w-${String(readSince)}`)
  if (readSince) {
    void refreshOwn(client, [key])
    await settle()
    await drain()
  }
  server = boardOf(card('a', 'todo'), card('b', 'todo'), card('c', 'doing'), card('theirs', 'doing'))
  const state = newSyncState()
  handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'a', changeKind: 'ticket.updated', ticketRevisionNo: 2, changeSeq: 1, writeId: `w-${String(readSince)}` })
  handleProjectFrame(client, 'p', state, { type: 'project.ticket.change', projectId: 'p', ticketId: 'theirs', changeKind: 'ticket.created', ticketRevisionNo: 1, changeSeq: 2 })
  await vi.advanceTimersByTimeAsync(BATCH_MS)
  expect(kinds()).toEqual([readSince ? 'cards' : 'board'])
  await drain()
  expect(held()).toEqual(server)
})

it('reads the whole Board when the cards cannot be read', async () => {
  watch(start)
  api.getProjectBoardCards.mockRejectedValueOnce(new Error('offline'))
  server = boardOf(card('a', 'todo'), card('c', 'doing'))
  applyBoardChanges(client, 'p', ['b'])
  await settle()
  await drain()
  expect(held()).toEqual(server)
})

describe('this tab\'s own write (PFI-325)', () => {
  it('reads the one card and not the Board, ends as a read of the Board would, and leaves the echo alone', async () => {
    watch(start)
    server = boardOf(card('b', 'todo'), card('c', 'doing'), card('a', 'doing'))
    noteWriteSent('mine')
    noteWriteSettled('mine')
    void refreshTicketCard(client, 'a', 'p')
    handleProjectFrame(client, 'p', newSyncState(), { type: 'project.ticket.change', projectId: 'p', ticketId: 'a', changeSeq: 2, changeKind: 'ticket.status_changed', writeId: 'mine' })
    await vi.advanceTimersByTimeAsync(BATCH_MS)
    expect(kinds()).toEqual(['cards'])
    await drain()
    expect(held()).toEqual(server)
    expect(api.getProjectBoard).not.toHaveBeenCalled()
  })

  it('reads the whole Board when a read was held back while a card moved, so that change is not lost', () => {
    watch(start)
    const release = holdBoardRefresh(client, 'p')
    void refreshProject(client, 'p')
    expect(release(false)).toBe(true)
    expect(holdBoardRefresh(client, 'p')(false)).toBe(false)
  })
})

describe('a Ticket that comes back, and the personal lists (PFI-325)', () => {
  it('reads them for a shelf change and for one without a kind, but not for this tab\'s own card write', async () => {
    client.setQueryData(queryKeys.favorites('w'), [])
    client.setQueryData(queryKeys.later('w', 'ACTIVE'), [])
    const invalidated = () => [queryKeys.favorites('w'), queryKeys.later('w', 'ACTIVE')].filter((queryKey) => client.getQueryState(queryKey)!.isInvalidated).length
    void refreshTicketCard(client, 'a', 'p')
    expect(invalidated()).toBe(0)
    for (const kind of ['ticket.unarchived', 'ticket.restored_from_trash', undefined]) {
      client.setQueryData(queryKeys.favorites('w'), [])
      client.setQueryData(queryKeys.later('w', 'ACTIVE'), [])
      void refreshTicketChanges(client, 'p', [{ ticketId: 'a', kind }])
      expect(invalidated(), String(kind)).toBe(2)
    }
  })
})
