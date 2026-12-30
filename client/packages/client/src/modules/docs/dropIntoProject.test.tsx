import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocNode, Project } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getDocTree: vi.fn(), getSpace: vi.fn(), moveDoc: vi.fn(), previewMoveDoc: vi.fn() }))
vi.mock('../../api', () => ({ api }))
// The real notes, with a spy: moveTo always ends by forgetting (failed moves, and pages that kept their place), so the
// call says the move is over.
vi.mock('./ownMoves', async (original) => {
  const real = await original<typeof import('./ownMoves')>()
  return { ...real, forgetOwnMove: vi.fn(real.forgetOwnMove) }
})

import { DocTree } from './DocTree'
import { forgetOwnMove, noteOwnMove, takeOwnMove } from './ownMoves'
import { renderWithProviders } from '../../test/renderWithProviders'

// PFI-085 AC 1 (lead decision M25): an empty Project the person may write to becomes a drop target only while a Doc is
// dragged, and goes away when the drag ends; past 20 of them a "More projects" row opens the Move dialog with that Doc.
const doc = (id: string, projectId: string | null = null): DocNode => ({
  id, parentId: null, title: id, position: 1, visibility: 'WORKSPACE', projectId, updatedAt: '2026-10-23T00:00:00Z', rights: { edit: true, manage: true },
})
const project = (id: string, createdAt = '2026-12-01T00:00:00Z', extra: Partial<Project> = {}): Project => ({
  id, name: `Project ${id}`, teamIds: [], participating: true, createdAt, ...extra,
})

/** A drag's data, as the browser hands the same object to every event of one drag. */
function dragData() {
  const store = new Map<string, string>()
  return {
    get types() { return [...store.keys()] },
    setData: (type: string, value: string) => store.set(type, value),
    getData: (type: string) => store.get(type) ?? '',
    effectAllowed: 'all',
    dropEffect: 'move',
  }
}

const dropRows = () => document.querySelectorAll('[data-drop-project]')

// The notes of moves are kept for the whole module (as in the app's tab), and a test that moves a page does not always read them
// back: each test starts with none, whatever ran before it (PFI-121, found with --sequence.shuffle).
const PAGES = ['child', 'kid', 'loose', 'other', 'placed', 'second', 'top']

beforeEach(() => {
  for (const id of PAGES) takeOwnMove(id)
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getDocTree.mockResolvedValue([doc('loose'), doc('placed', 'full')])
  api.moveDoc.mockResolvedValue(undefined)
  api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 1, fromProjectId: null, toProjectId: null, changesProject: false, newParentId: null } })
})
afterEach(() => cleanup())

function mount(selectedId: string | null = null) {
  return renderWithProviders(
    <DocTree workspaceId="w" selectedId={selectedId} onSelect={() => undefined} />,
    { route: '/w/w/docs', path: '/w/:workspaceId/docs' },
  )
}

async function startDrag(title: string) {
  const row = (await screen.findByRole('link', { name: new RegExp(title) })).closest('.doc-tree-row')!
  const data = dragData()
  fireEvent.dragStart(row, { dataTransfer: data })
  return { row, data }
}

describe('dropping a Doc into an empty Project', () => {
  it('offers the empty Projects only while a Doc is dragged, and a drop there moves it to that Project', async () => {
    api.getSpace.mockResolvedValue({
      teams: [], channels: [], dms: [],
      projects: [project('full'), project('empty'), project('other', '2026-12-02T00:00:00Z', { participating: false }), project('old', '2026-11-01T00:00:00Z', { archivedAt: '2026-11-02T00:00:00Z' })],
    })
    mount()
    await screen.findByRole('link', { name: /loose/ })
    expect(dropRows()).toHaveLength(0)

    const { row, data } = await startDrag('loose')
    await waitFor(() => expect(dropRows()).toHaveLength(1))
    const target = document.querySelector('[data-drop-project="empty"]')!
    expect(target.textContent).toBe('Move into Project empty')

    fireEvent.dragOver(target, { dataTransfer: data })
    expect(target.className).toContain('is-drop')
    fireEvent.drop(target, { dataTransfer: data })
    await waitFor(() => expect(api.moveDoc).toHaveBeenCalledWith('loose', { parentId: null, beforeId: undefined, projectId: 'empty' }))
    expect(dropRows()).toHaveLength(0)
    fireEvent.dragEnd(row, { dataTransfer: data })
    expect(dropRows()).toHaveLength(0)
  })

  it('takes the targets away when the drag ends without a drop', async () => {
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [project('full'), project('empty')] })
    mount()
    const { row, data } = await startDrag('loose')
    await waitFor(() => expect(dropRows()).toHaveLength(1))
    act(() => { fireEvent.dragEnd(row, { dataTransfer: data }) })
    expect(dropRows()).toHaveLength(0)
    expect(api.moveDoc).not.toHaveBeenCalled()
  })

  it('shows the 20 newest empty Projects and a More projects row that opens the Move dialog with the dragged Doc', async () => {
    const many = Array.from({ length: 22 }, (_, index) => project(`e${String(index).padStart(2, '0')}`, `2026-11-${String(index + 1).padStart(2, '0')}T00:00:00Z`))
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [project('full'), ...many] })
    mount()
    const { data } = await startDrag('loose')
    await waitFor(() => expect(dropRows()).toHaveLength(21))
    expect(document.querySelector('[data-drop-project="e21"]')).not.toBeNull()
    expect(document.querySelector('[data-drop-project="e01"]')).toBeNull()
    const more = document.querySelector('[data-drop-project="more"]')!
    expect(more.textContent).toBe('More projects…')
    fireEvent.drop(more, { dataTransfer: data })
    expect(await screen.findByRole('dialog', { name: 'Move document' })).toBeTruthy()
    expect(api.moveDoc).not.toHaveBeenCalled()
    expect(dropRows()).toHaveLength(0)
  })
})

describe('a move made here is known as this tab’s own (PFI-085 #7)', () => {
  const tree = () => [doc('loose'), { ...doc('kid'), parentId: 'loose' }, doc('placed', 'full')]
  const space = { teams: [], channels: [], dms: [], projects: [project('full'), project('empty')] }
  /** The server's tree: a move changes it, so the tree read after the answer shows where pages are now. */
  let server: DocNode[] = []
  const serve = (nodes: DocNode[]) => {
    server = nodes
    api.getDocTree.mockImplementation(() => Promise.resolve(server))
    api.moveDoc.mockImplementation((id: string, request: { parentId: string | null; projectId?: string | null }) => {
      const moving = new Set([id, ...server.filter((n) => n.parentId === id).map((n) => n.id)])
      server = server.map((n) => n.id === id ? { ...n, parentId: request.parentId, ...(request.projectId !== undefined ? { projectId: request.projectId } : {}) }
        : moving.has(n.id) && request.projectId !== undefined ? { ...n, projectId: request.projectId } : n)
      return Promise.resolve(undefined)
    })
  }
  const moveOver = () => waitFor(() => expect(forgetOwnMove).toHaveBeenCalled())

  beforeEach(() => {
    vi.mocked(forgetOwnMove).mockClear()
    api.getSpace.mockResolvedValue(space)
  })

  /** `open`: a page to select, so the path to it (its parent) is expanded. */
  async function dropOn(title: string, target: () => Element | null, open: string | null = null) {
    mount(open)
    await screen.findByRole('link', { name: new RegExp(title) })
    const { data } = await startDrag(title)
    await waitFor(() => expect(target()).not.toBeNull())
    fireEvent.drop(target()!, { dataTransfer: data })
  }
  const emptyProject = () => document.querySelector('[data-drop-project="empty"]')
  const row = (title: string) => () => screen.queryAllByRole('link').find((item) => item.textContent?.includes(title))?.closest('.doc-tree-row') ?? null

  it('notes the page and the sub-pages that go with it, so their open pages do not report someone else’s move', async () => {
    serve(tree())
    await dropOn('loose', emptyProject)
    await moveOver()
    expect(takeOwnMove('loose')).toBe(true)
    expect(takeOwnMove('kid')).toBe(true)
    expect(takeOwnMove('placed')).toBe(false)
  })

  it('notes only the page when it stays in its project: its sub-pages keep their place', async () => {
    serve([...tree(), doc('other')])
    await dropOn('loose', row('other'))
    await moveOver()
    expect(api.moveDoc).toHaveBeenCalledWith('loose', { parentId: 'other', beforeId: undefined })
    expect(takeOwnMove('loose')).toBe(true)
    expect(takeOwnMove('kid')).toBe(false)
  })

  it('sends nothing and notes nothing for a drop that leaves the page where it is (its own parent, already last)', async () => {
    serve([doc('top'), { ...doc('child'), parentId: 'top' }])
    await dropOn('child', row('top'), 'child')
    expect(takeOwnMove('child')).toBe(false)
    // A real move after it, carried out to its end: the only request is that one.
    const { data } = await startDrag('child')
    await waitFor(() => expect(document.querySelector('[data-drop-project="empty"]')).not.toBeNull())
    fireEvent.drop(document.querySelector('[data-drop-project="empty"]')!, { dataTransfer: data })
    await moveOver()
    expect(api.moveDoc.mock.calls).toEqual([['child', { parentId: null, beforeId: undefined, projectId: 'empty' }]])
    // That move changed the page's place, so it is noted (and taken here, leaving no note behind).
    expect(takeOwnMove('child')).toBe(true)
  })

  it('forgets the note of a page the server kept in its place, so a later move by someone else is still told', async () => {
    serve([doc('top'), { ...doc('child'), parentId: 'top' }, { ...doc('second'), parentId: 'top', position: 2 }])
    // The server answers the move but keeps the page where it was (a stale tree here said it would change place).
    api.moveDoc.mockResolvedValue(undefined)
    await dropOn('second', row('child'), 'second')
    await moveOver()
    expect(api.moveDoc).toHaveBeenCalled()
    expect(takeOwnMove('second')).toBe(false)
  })

  it('a reorder under the same parent is sent, and notes nothing (the place is the same)', async () => {
    serve([doc('top'), { ...doc('child'), parentId: 'top' }, { ...doc('second'), parentId: 'top', position: 2 }])
    await dropOn('child', row('top'), 'child')
    await moveOver()
    expect(api.moveDoc).toHaveBeenCalledWith('child', { parentId: 'top', beforeId: undefined })
    expect(takeOwnMove('child')).toBe(false)
  })

  it('forgets the note when the move fails, so a later move by someone else is still told', async () => {
    serve(tree())
    api.moveDoc.mockRejectedValue(new Error('offline'))
    await dropOn('loose', emptyProject)
    // The tree has reported the failure, so the move is over; each note is read once (reading takes it).
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(takeOwnMove('loose')).toBe(false)
    expect(takeOwnMove('kid')).toBe(false)
  })

  it('keeps no other note: one made before is untouched by a move of another page', async () => {
    serve(tree())
    noteOwnMove(['placed'])
    await dropOn('loose', emptyProject)
    await moveOver()
    expect(takeOwnMove('placed')).toBe(true)
  })
})

// A Project in the trash is in no list, and one the person has no part in is not named to them (PFI-299).
describe('a group of the tree whose Project is not in the list', () => {
  it.each([
    [{ trashedProject: { name: 'Harbor' } }, 'Harbor'],
    [{ trashedProject: { name: null } }, '휴지통에 있는 프로젝트'],
    [{}, '프로젝트'],
  ])('is never named by its id: %o', async (more, name) => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    api.getDocTree.mockResolvedValue([{ ...doc('placed', '85c3a17a-gone'), ...more }])
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [] })
    mount()
    expect((await screen.findAllByText(name)).length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain('85c3a17a')
  })
})
