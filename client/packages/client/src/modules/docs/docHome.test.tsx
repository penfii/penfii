import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getDocTree: vi.fn(), getDocTemplates: vi.fn(), getDocHome: vi.fn(), getDocRecent: vi.fn(), getDocActivity: vi.fn(),
  getFavorites: vi.fn(), getDocProjectConflicts: vi.fn(), deleteDocView: vi.fn(), clearDocViews: vi.fn(),
  previewMoveDoc: vi.fn(), moveDoc: vi.fn(), getDocTemplate: vi.fn(), me: vi.fn(), getDoc: vi.fn(), getSpace: vi.fn(), repairDocProjectConflict: vi.fn(), listWorkspaces: vi.fn(), getProjectPins: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocsScreen } from './DocsScreen'
import { MoveDocDialog } from './MoveDocDialog'
import { renderWithProviders } from '../../test/renderWithProviders'
import { CreateContext } from '../../shell/create'
import { ApiError } from '@penfii/api-client'

const recent = { items: [{ docId: 'd1', title: 'Plan', projectId: 'p', projectName: 'Alpha', path: [], pathTruncated: false, lastAt: '2026-12-01T00:00:00Z', kinds: [{ kind: 'VIEWED', at: '2026-12-01T00:00:00Z' }] }], nextCursor: null }
const feed = (n = 1) => ({
  items: Array.from({ length: n }, (_, i) => ({ kind: 'EDITED', docId: `f${i}`, title: `Feed ${i}`, projectId: null, projectName: null, actorId: 'u', actorName: 'Kim', at: '2026-12-01T00:00:00Z', firstAt: '2026-12-01T00:00:00Z', count: 3, detail: null })),
  nextCursor: null,
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Kim' })
  api.getDocTree.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getSpace.mockResolvedValue({ projects: [], teams: [] })
  api.getDocProjectConflicts.mockResolvedValue([])
  api.getDocHome.mockResolvedValue({ projects: [{ projectId: 'p', name: 'Alpha', docCount: 4, latest: null, keyDocs: [{ pinId: 'k', docId: 'd9', title: 'Handbook' }] }], unassigned: { docCount: 2, latest: null } })
  api.getDocRecent.mockResolvedValue(recent)
  api.getDocActivity.mockResolvedValue(feed())
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
})
afterEach(cleanup)

const mount = (route = '/w/w/docs') => renderWithProviders(<DocsScreen withTree />, { route, path: '/w/:workspaceId/docs' })

describe('The doc home', () => {
  it('shows each card from its own request: recent, key docs, activity and projects', async () => {
    mount()
    expect(await screen.findByText('Plan')).toBeTruthy()
    expect(await screen.findByText('Handbook')).toBeTruthy()
    expect(await screen.findByText(/Kim edited a document 3 times/)).toBeTruthy()
    expect(await screen.findByText('2 document(s)')).toBeTruthy()
  })

  it('keeps the other cards when one card fails', async () => {
    api.getDocActivity.mockRejectedValue(new Error('boom'))
    mount()
    expect(await screen.findByText('Plan')).toBeTruthy()
    expect(await screen.findByText('Handbook')).toBeTruthy()
    expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0)
  })

  it('removes one opened record and clears the history without touching anything else', async () => {
    api.deleteDocView.mockResolvedValue(undefined)
    api.clearDocViews.mockResolvedValue(undefined)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove this document from my opened history' }))
    await waitFor(() => expect(api.deleteDocView).toHaveBeenCalledWith('d1'))
    fireEvent.click(screen.getByRole('button', { name: 'Clear my opened history' }))
    await waitFor(() => expect(api.clearDocViews).toHaveBeenCalledWith('w'))
  })

  it('opens the full activity list with a kind filter and goes back', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'More' }))
    expect(await screen.findByText('Feed 0')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Comments' }))
    await waitFor(() => expect(api.getDocActivity).toHaveBeenLastCalledWith('w', expect.objectContaining({ kind: 'COMMENTED' })))
    fireEvent.click(screen.getByRole('button', { name: 'Back to doc home' }))
    expect(await screen.findByText('Doc home')).toBeTruthy()
  })

  it('offers a repair for a page in another project than its parent, one page at a time, and runs it only once confirmed (PFI-074 #7)', async () => {
    api.getDocProjectConflicts.mockResolvedValue([{ id: 'c1', title: 'Odd', projectId: null, parentId: 'pp', parentTitle: 'Top', parentProjectId: 'p', subtreeSize: 2, canAdopt: true }])
    api.getSpace.mockResolvedValue({ projects: [{ id: 'p', name: 'Alpha' }], teams: [], channels: [], dms: [] })
    api.repairDocProjectConflict.mockResolvedValue(undefined)
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Use the parent page’s project' }))
    let confirm = await screen.findByRole('dialog', { name: 'Repair this page?' })
    expect(confirm.textContent).toMatch(/“Odd” and its sub-pages \(2 page\(s\) in all\) move into the project of the parent page “Top” \(Alpha\)/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Repair this page?' })).toBeNull())
    expect(api.repairDocProjectConflict).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Detach from the project' }))
    confirm = await screen.findByRole('dialog', { name: 'Repair this page?' })
    expect(confirm.textContent).toMatch(/becomes a top-level page/)
    fireEvent.click(within(confirm).getByRole('button', { name: 'Detach from the project' }))
    await waitFor(() => expect(api.repairDocProjectConflict).toHaveBeenCalledWith('c1', { parentId: 'pp', action: 'DETACH' }))
    expect(api.repairDocProjectConflict).toHaveBeenCalledTimes(1)
  })
})

describe('The move dialog', () => {
  const node = { id: 'n', parentId: null, title: 'Page', position: 0, visibility: 'WORKSPACE' as const, projectId: null, updatedAt: '', rights: { edit: true, manage: true } }
  const other = { ...node, id: 'o', title: 'Other', projectId: 'p' }

  it('shows the server preview, the subpages that go along and the Project change, then moves with the Project', async () => {
    api.getSpace.mockResolvedValue({ projects: [{ id: 'p', name: 'Alpha' }], teams: [] })
    api.previewMoveDoc.mockResolvedValue({ ok: true, plan: { pages: 3, fromProjectId: null, toProjectId: 'p', changesProject: true, newParentId: null } })
    const onMove = vi.fn()
    renderWithProviders(<MoveDocDialog workspaceId="w" node={node} nodes={[node, other]} onClose={() => undefined} onMove={onMove} />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(await within(dialog).findByLabelText('Project'), { target: { value: 'p' } })
    expect(await within(dialog).findByText(/2 subpage\(s\) move together/)).toBeTruthy()
    expect(api.previewMoveDoc).toHaveBeenLastCalledWith('n', { parentId: null, projectId: 'p' })
    expect(await within(dialog).findByText(/from “No project” to “Alpha”/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }))
    expect(onMove).toHaveBeenCalledWith('n', { parentId: null, projectId: 'p' })
  })

  it('says why a move is blocked and does not offer it', async () => {
    api.getSpace.mockResolvedValue({ projects: [], teams: [] })
    api.previewMoveDoc.mockResolvedValue({ ok: false, code: 'doc_project_mismatch', message: 'different project' })
    renderWithProviders(<MoveDocDialog workspaceId="w" node={node} nodes={[node]} onClose={() => undefined} onMove={() => undefined} />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/It cannot be moved: different project/)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Move' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

const draft = (context?: { projectId: string | null; parentId: string | null }) => JSON.stringify({ title: 'Half done', content: { schema: 'penfii.doc', version: 1, blocks: [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'x', styles: {} }], children: [] }] }, ...(context ? { context } : {}) })

describe('New document with a saved draft', () => {
  it('asks to continue or to discard before starting another one, and discarding removes the draft', async () => {
    localStorage.setItem('penfii.doc.newDraft.v1:u1:w', draft())
    mount()
    await screen.findByText('Draft in progress')
    const head = screen.getByRole('heading', { name: 'Doc home' }).parentElement as HTMLElement
    fireEvent.click(within(head).getByRole('button', { name: 'New document' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('You have a document in progress')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard and start new' }))
    // Written by the earlier version, whose tab may still be open: discarding it is confirmed.
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard this draft?' })).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(localStorage.getItem('penfii.doc.newDraft.v1:u1:w')).toBeNull())
  })

  it('does not create the draft somewhere else when its parent page is gone: it offers to continue here or discard', async () => {
    localStorage.setItem('penfii.doc.newDraft.v1:u1:w', draft({ projectId: null, parentId: 'deleted' }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('The place this draft was started is not available')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Discard' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Discard this draft?' })).getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(Object.keys(localStorage).filter((key) => key.startsWith('penfii.doc.'))).toEqual([]))
  })
})

describe('Starting from a template', () => {
  it('previews the template text and suggests a title with the date', async () => {
    api.getDocTemplates.mockResolvedValue([{ id: 't1', name: 'Weekly', createdBy: 'u' }])
    api.getDocTemplate.mockResolvedValue({ id: 't1', name: 'Weekly', createdBy: 'u', contentMd: 'Agenda items' })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Start from “Weekly”' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Agenda items')).toBeTruthy()
    expect((within(dialog).getByLabelText('Title') as HTMLInputElement).value).toMatch(/^Weekly · \d{4}-\d{2}-\d{2}$/)
  })
})

describe('Projects and the shape of the tree from the Doc home (M32)', () => {
  const withCreate = (create: (kind: string) => void, route = '/w/w/docs', projectId?: string) =>
    renderWithProviders(<CreateContext.Provider value={create}><DocsScreen withTree projectId={projectId} /></CreateContext.Provider>, { route, path: '/w/:workspaceId/docs' })

  it('offers “New project” on the all-Docs home to someone who may create projects, through the usual create flow', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'ADMIN' }])
    const create = vi.fn()
    withCreate(create)
    fireEvent.click(await screen.findByRole('button', { name: '+ New project' }))
    expect(create).toHaveBeenCalledWith('project')
  })

  it('does not offer it to a member, nor on a project’s own Docs home', async () => {
    withCreate(vi.fn())
    expect(await screen.findByText('Plan')).toBeTruthy()
    await waitFor(() => expect(api.listWorkspaces).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '+ New project' })).toBeNull()
    cleanup()
    api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'OWNER' }])
    withCreate(vi.fn(), '/w/w/docs', 'p')
    expect(await screen.findByText('Plan')).toBeTruthy()
    await waitFor(() => expect(api.listWorkspaces).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: '+ New project' })).toBeNull()
  })

  it('explains in the empty tree that a page holds sub-pages and there are no folders', async () => {
    mount()
    const help = await screen.findByRole('note', { name: 'How pages are organised' })
    expect(help.textContent).toMatch(/A page can hold sub-pages/)
    expect(help.textContent).toMatch(/no separate folders/)
    // It is the empty state itself: nothing to dismiss.
    expect(within(help).queryByRole('button')).toBeNull()
  })

  it('shows the same note once there are pages, until the person dismisses it', async () => {
    api.getDocTree.mockResolvedValue([{ id: 'd1', parentId: null, title: 'One', position: 1, visibility: 'WORKSPACE', projectId: null, updatedAt: '2026-12-01T00:00:00Z', rights: { edit: true, manage: true } }])
    localStorage.removeItem('penfii.docs.treeHelp.seen:u1')
    mount()
    const help = await screen.findByRole('note', { name: 'How pages are organised' })
    fireEvent.click(within(help).getByRole('button', { name: 'Got it' }))
    expect(screen.queryByRole('note', { name: 'How pages are organised' })).toBeNull()
    cleanup()
    mount()
    expect(await screen.findAllByText('One')).toBeTruthy()
    expect(screen.queryByRole('note', { name: 'How pages are organised' })).toBeNull()
    localStorage.removeItem('penfii.docs.treeHelp.seen:u1')
  })
})

describe('A project home the person can no longer read (PFI-077 #5)', () => {
  const project = () => renderWithProviders(<DocsScreen withTree projectId="p" />, { route: '/w/w/projects/p/docs', path: '/w/:workspaceId/projects/:projectId/docs' })

  it('is one state of its own with a way to all documents, not a set of failing cards', async () => {
    const gone = new ApiError(404, 'not_found', 'not found')
    api.getDocHome.mockRejectedValue(gone)
    api.getDocRecent.mockRejectedValue(gone)
    api.getDocActivity.mockRejectedValue(gone)
    project()
    expect(await screen.findByRole('heading', { name: 'You can no longer see this project’s documents' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Go to all documents' }).getAttribute('href')).toBe('/w/w/docs')
    expect(screen.queryByRole('region', { name: 'Continue working' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New document' })).toBeNull()
  })

  it('keeps a failure that is not about access in the card that failed', async () => {
    api.getDocHome.mockRejectedValue(new ApiError(500, 'internal', 'boom'))
    project()
    expect(await screen.findByText('Plan')).toBeTruthy()
    expect((await screen.findAllByRole('alert')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('heading', { name: 'You can no longer see this project’s documents' })).toBeNull()
  })
})

describe('Project knowledge on the all-Docs home (PFI-079)', () => {
  it('shows each project’s latest updated document with when it was updated (#5)', async () => {
    api.getDocHome.mockResolvedValue({
      projects: [{ projectId: 'p', name: 'Alpha', docCount: 4, latest: { docId: 'd3', title: 'Release notes', at: '2026-12-01T09:30:00Z' }, keyDocs: [] }],
      unassigned: { docCount: 2, latest: { docId: 'd4', title: 'Loose page', at: '2026-11-30T08:00:00Z' } },
    })
    mount()
    const card = await screen.findByRole('region', { name: 'Projects' })
    expect(await within(card).findByRole('link', { name: 'Release notes' })).toBeTruthy()
    const times = [...card.querySelectorAll('time')].map((time) => time.getAttribute('dateTime'))
    expect(times).toEqual(['2026-12-01T09:30:00Z', '2026-11-30T08:00:00Z'])
    expect(card.textContent).toMatch(/updated /)
  })
})

describe('Managing key docs from the Doc home (PFI-079 #8)', () => {
  const pins = (canManage: boolean) => ({ canManage, pins: [{ id: 'k', title: 'Handbook', url: null, doc: { id: 'd9', title: 'Handbook' }, ticket: null }] })
  const project = () => renderWithProviders(<DocsScreen withTree projectId="p" />, { route: '/w/w/projects/p/docs', path: '/w/:workspaceId/projects/:projectId/docs' })

  it('opens the project’s pins, as on its overview, for someone who may change them', async () => {
    api.getProjectPins.mockResolvedValue(pins(true))
    project()
    const card = await screen.findByRole('region', { name: 'Key docs' })
    fireEvent.click(await within(card).findByRole('button', { name: 'Manage key docs' }))
    const dialog = await screen.findByRole('dialog', { name: 'Manage key docs' })
    expect(await within(dialog).findByRole('button', { name: 'Pin a key doc' })).toBeTruthy()
    expect(within(dialog).getByRole('link', { name: 'Handbook' })).toBeTruthy()
  })

  it('offers no entry on a project home to someone who may not change its pins', async () => {
    api.getProjectPins.mockResolvedValue(pins(false))
    project()
    const card = await screen.findByRole('region', { name: 'Key docs' })
    await waitFor(() => expect(api.getProjectPins).toHaveBeenCalledWith('p'))
    expect(await within(card).findByRole('link', { name: 'Handbook' })).toBeTruthy()
    expect(within(card).queryByRole('button', { name: 'Manage key docs' })).toBeNull()
  })

  it('asks for the project first on the all-Docs home, and says when its pins are not theirs to change', async () => {
    api.getSpace.mockResolvedValue({ projects: [{ id: 'p', name: 'Alpha' }, { id: 'q', name: 'Beta' }], teams: [], channels: [], dms: [] })
    api.getProjectPins.mockImplementation((id: string) => Promise.resolve(pins(id === 'p')))
    mount()
    const card = await screen.findByRole('region', { name: 'Key docs' })
    fireEvent.click(await within(card).findByRole('button', { name: 'Manage key docs' }))
    const dialog = await screen.findByRole('dialog', { name: 'Manage key docs' })
    expect(within(dialog).queryByRole('button', { name: 'Pin a key doc' })).toBeNull()
    const select = await within(dialog).findByLabelText('Project')
    await within(dialog).findByRole('option', { name: 'Beta' })
    fireEvent.change(select, { target: { value: 'q' } })
    expect(await within(dialog).findByText('Only the project’s admins can change its key docs.')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Pin a key doc' })).toBeNull()
    fireEvent.change(select, { target: { value: 'p' } })
    expect(await within(dialog).findByRole('button', { name: 'Pin a key doc' })).toBeTruthy()
  })
})

describe('Resuming a draft checks how its parent page is shared (PFI-078 #9)', () => {
  const parent = (visibility: string) => ({ id: 'p1', parentId: null, title: 'Parent', position: 1, visibility, projectId: null, updatedAt: '2026-12-01T00:00:00Z', rights: { edit: true, manage: true } })
  const saved = (parentVisibility?: string) => JSON.stringify({ v: 2, title: 'Half done', markdown: 'x', savedAt: 1, context: { projectId: null, parentId: 'p1', ...(parentVisibility ? { parentVisibility } : {}) } })
  function Where() {
    const location = useLocation()
    return <output data-testid="where">{location.search}</output>
  }
  const mountWithWhere = (route = '/w/w/docs') => renderWithProviders(<><DocsScreen withTree /><Where /></>, { route, path: '/w/:workspaceId/docs' })

  it('keeps the parent’s sharing with the draft’s place when it is written', async () => {
    api.getDocTree.mockResolvedValue([parent('RESTRICTED')])
    localStorage.removeItem('penfii.doc.newDraft.v1:u1:w')
    mountWithWhere('/w/w/docs?draft=1&parent=p1')
    await screen.findAllByText('Parent')
    fireEvent.change(await screen.findByRole('textbox', { name: 'Title (required)' }), { target: { value: 'New one' } })
    const own = `penfii.doc.newDraft.v1:u1:w:${sessionStorage.getItem('penfii.tab.id') ?? ''}`
    await waitFor(() => expect(JSON.parse(localStorage.getItem(own) ?? '{}').context).toEqual({ projectId: null, parentId: 'p1', parentVisibility: 'RESTRICTED' }))
    localStorage.removeItem('penfii.doc.newDraft.v1:u1:w')
  })

  it('resumes under the parent when it is shared as before', async () => {
    api.getDocTree.mockResolvedValue([parent('RESTRICTED')])
    localStorage.setItem('penfii.doc.newDraft.v1:u1:w', saved('RESTRICTED'))
    mountWithWhere()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('?draft=1&parent=p1'))
    expect(screen.queryByRole('dialog')).toBeNull()
    localStorage.removeItem('penfii.doc.newDraft.v1:u1:w')
  })

  it('asks when the parent is shared differently now: under it, at the top level, or discard; nothing is resumed silently', async () => {
    api.getDocTree.mockResolvedValue([parent('WORKSPACE')])
    localStorage.setItem('penfii.doc.newDraft.v1:u1:w', saved('RESTRICTED'))
    mountWithWhere()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    let dialog = await screen.findByRole('dialog', { name: 'The page this draft was started under is shared differently now' })
    expect(screen.getByTestId('where').textContent).toBe('')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue at the top level' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('?draft=1'))
    cleanup()

    mountWithWhere()
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
    dialog = await screen.findByRole('dialog', { name: 'The page this draft was started under is shared differently now' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue under it' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('?draft=1&parent=p1'))
    localStorage.removeItem('penfii.doc.newDraft.v1:u1:w')
  })
})

describe('Doc feeds that answer an empty page with a cursor (PFI-080)', () => {
  const page = (items: number, nextCursor: string | null) => ({ ...feed(items), nextCursor })
  const cursors = (fn: typeof api.getDocActivity) => fn.mock.calls.map((call) => (call[1] as { cursor?: string }).cursor)

  it('follows the cursor on the home card until a page has rows, showing loading meanwhile, never empty', async () => {
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    api.getDocActivity.mockImplementation(async (_w: string, query: { cursor?: string }) => {
      if (!query.cursor) return page(0, 'c1')
      await held
      return page(1, null)
    })
    mount()
    const card = await screen.findByRole('region', { name: 'Doc activity in your organization' })
    await waitFor(() => expect(cursors(api.getDocActivity)).toEqual([undefined, 'c1']))
    expect(within(card).getByRole('status').textContent).toBe('Loading')
    expect(within(card).queryByText(/There is no doc activity/)).toBeNull()
    release()
    expect(await within(card).findByText(/Kim edited a document 3 times/)).toBeTruthy()
    expect(within(card).queryByText(/There is no doc activity/)).toBeNull()
  })

  it('says empty only when the cursor ends', async () => {
    api.getDocActivity.mockImplementation(async (_w: string, query: { cursor?: string }) => (query.cursor === 'c2' ? page(0, null) : page(0, query.cursor ? 'c2' : 'c1')))
    api.getDocRecent.mockImplementation(async (_w: string, query: { cursor?: string }) => (query.cursor ? { items: [], nextCursor: null } : { items: [], nextCursor: 'r1' }))
    mount()
    expect(await screen.findByText('There is no doc activity you can see in the last 90 days.')).toBeTruthy()
    expect(await screen.findByText('Documents you open or edit recently appear here.')).toBeTruthy()
    expect(cursors(api.getDocActivity)).toEqual([undefined, 'c1', 'c2'])
    expect(cursors(api.getDocRecent)).toEqual([undefined, 'r1'])
  })

  it('reads at most three more pages, then says only older entries may follow instead of empty', async () => {
    api.getDocActivity.mockImplementation(async (_w: string, query: { cursor?: string }) => page(0, `after-${query.cursor ?? 'start'}`))
    mount()
    expect(await screen.findByText('Nothing you can open among the newest entries. Older ones may follow.')).toBeTruthy()
    expect(cursors(api.getDocActivity)).toEqual([undefined, 'after-start', 'after-after-start', 'after-after-after-start'])
    expect(screen.queryByText(/There is no doc activity/)).toBeNull()
  })

  it('the full list follows the same way, and offers Load more without the empty hint while the cursor goes on', async () => {
    api.getDocActivity.mockImplementation(async (_w: string, query: { cursor?: string; limit?: number }) => {
      if (query.limit !== 30) return page(1, null)
      const at = Number((query.cursor ?? 'c0').slice(1))
      // Four empty pages (the first read and three more), then a page with rows.
      return at < 4 ? page(0, `c${at + 1}`) : page(2, null)
    })
    mount('/w/w/docs?feed=1')
    expect(await screen.findByText('Nothing you can open among the newest entries. Older ones may follow.')).toBeTruthy()
    expect(screen.queryByText(/There is no doc activity/)).toBeNull()
    const full = () => api.getDocActivity.mock.calls.filter((call) => (call[1] as { limit?: number }).limit === 30).length
    expect(full()).toBe(4)
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findAllByText(/Kim edited a document 3 times/)).toHaveLength(2)
    expect(full()).toBe(5)
    expect(screen.queryByText(/Nothing you can open among/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })
})

describe('the activity card of a Project’s Docs (UI-2-A-7)', () => {
  it('is named for the Project it lists, not for the organization', async () => {
    renderWithProviders(<DocsScreen withTree projectId="p" />, { route: '/w/w/projects/p/docs', path: '/w/:workspaceId/projects/:projectId/docs' })
    expect(await screen.findByRole('heading', { name: 'Doc activity in this project' })).toBeTruthy()
    expect(screen.queryByText('Doc activity in your organization')).toBeNull()
  })
})
