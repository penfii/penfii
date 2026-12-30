import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocNode, DocPage } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDoc: vi.fn(), getDocTree: vi.fn(), getDocComments: vi.fn(), getDocParticipants: vi.fn(), getDocTemplates: vi.fn(), resolveReferences: vi.fn(),
  referenceCandidates: vi.fn(), serverInfo: vi.fn(), getDocReferences: vi.fn(), me: vi.fn(), getSpace: vi.fn(), recordDocView: vi.fn(),
  moveDoc: vi.fn(), getDocVersions: vi.fn(), getFavorites: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
// The real notes, with a spy: a move made in the tree ends by forgetting, so the call says that move is over.
vi.mock('./ownMoves', async (original) => {
  const real = await original<typeof import('./ownMoves')>()
  return { ...real, forgetOwnMove: vi.fn(real.forgetOwnMove) }
})

import { DocPageView } from './DocPageView'
import { DocTree } from './DocTree'
import { forgetOwnMove, noteOwnMove } from './ownMoves'
import { queryKeys } from '../../data/queryKeys'
import { renderWithProviders } from '../../test/renderWithProviders'

const page = (over: Partial<DocPage> = {}): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: 'a', parentId: null, title: 'Plan', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: 'Text', revisionNo: 3, latestVersionNo: null, hasUnversionedChanges: true, materializedAt: '', updatedAt: '', updatedBy: null, createdBy: 'u1',
  liveEditing: false, myRole: 'MANAGER', rights: { edit: true, manage: true }, ...over,
})
const node = (id: string, title: string): DocNode => ({ id, parentId: null, title, position: 1, visibility: 'WORKSPACE', projectId: 'b', updatedAt: '', rights: { edit: true, manage: true } })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getDoc.mockResolvedValue(page())
  api.getDocTree.mockResolvedValue([node('top', 'Roadmap')])
  api.getDocComments.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocParticipants.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.getDocVersions.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }], channels: [], dms: [] })
  api.recordDocView.mockResolvedValue(undefined)
})
afterEach(cleanup)

/** The page as the live refresh would read it again after a move. The server has it so too: the page may read it once more. */
async function arrives(client: ReturnType<typeof renderWithProviders>['client'], over: Partial<DocPage>) {
  api.getDoc.mockResolvedValue(page(over))
  await act(async () => { client.setQueryData(queryKeys.doc('p1'), page(over)) })
}

describe('A document moved while it is open (PFI-085 #7)', () => {
  it('says that someone else moved it, and where it is now', async () => {
    const { client } = renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    await screen.findByRole('heading', { name: 'Plan' })
    expect(screen.queryByText(/Someone moved this document/)).toBeNull()
    await arrives(client, { projectId: 'b', parentId: 'top' })
    const notice = await screen.findByText(/Someone moved this document while you had it open/)
    await waitFor(() => expect(notice.textContent).toMatch(/It is now in: Beta \(under “Roadmap”\)/))
    fireEvent.click(screen.getByRole('button', { name: 'OK' }))
    expect(screen.queryByText(/Someone moved this document/)).toBeNull()
  })

  it('says nothing when this tab moved it itself', async () => {
    const { client } = renderWithProviders(<DocPageView workspaceId="w" docId="p1" scopeProjectId="a" />, { route: '/w/w/projects/a/docs', path: '/w/:workspaceId/projects/:projectId/docs' })
    await screen.findByRole('heading', { name: 'Plan' })
    noteOwnMove(['p1'])
    await arrives(client, { projectId: 'b' })
    // The page has been drawn with its new place (the project tab says it is elsewhere) before looking for the notice.
    expect(await screen.findByRole('link', { name: 'Open in its new location' })).toBeTruthy()
    expect(screen.queryByText(/Someone moved this document/)).toBeNull()
    // The note is used once: a later move by someone else is told again.
    await arrives(client, { projectId: 'a' })
    expect(await screen.findByText(/Someone moved this document while you had it open/)).toBeTruthy()
  })

  it('drops a note left from a move made before the page was open, so a later move by someone else is told', async () => {
    noteOwnMove(['p1'])
    const { client } = renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    await screen.findByRole('heading', { name: 'Plan' })
    await arrives(client, { projectId: 'b' })
    expect(await screen.findByText(/Someone moved this document while you had it open/)).toBeTruthy()
  })

  it('a drop that keeps the page in its place hides nothing: someone else’s later move is still told (review #3)', async () => {
    // The page is at the top of Project Alpha with a page after it, so the drop on Alpha's heading is sent (a reorder)
    // and the server keeps it in the same place.
    api.getDocTree.mockResolvedValue([{ ...node('p1', 'Plan'), projectId: 'a' }, { ...node('later', 'Later'), projectId: 'a', position: 2 }])
    api.moveDoc.mockResolvedValue(undefined)
    vi.mocked(forgetOwnMove).mockClear()
    const { client } = renderWithProviders(
      <><DocTree workspaceId="w" selectedId="p1" onSelect={() => undefined} /><DocPageView workspaceId="w" docId="p1" /></>,
      { route: '/w/w/docs', path: '/w/:workspaceId/docs' },
    )
    await screen.findByRole('heading', { name: 'Plan' })
    const row = (await screen.findByRole('link', { name: /Plan/ })).closest('.doc-tree-row')!
    const store = new Map<string, string>()
    const data = { get types() { return [...store.keys()] }, setData: (type: string, value: string) => store.set(type, value), getData: (type: string) => store.get(type) ?? '', effectAllowed: 'all', dropEffect: 'move' }
    fireEvent.dragStart(row, { dataTransfer: data })
    const heading = screen.getAllByRole('button').find((button) => button.classList.contains('doc-group') && button.textContent?.includes('Alpha'))!
    fireEvent.drop(heading, { dataTransfer: data })
    await waitFor(() => expect(forgetOwnMove).toHaveBeenCalled())
    expect(api.moveDoc).toHaveBeenCalledWith('p1', { parentId: null, beforeId: undefined, projectId: 'a' })
    expect(screen.queryByText(/Someone moved this document/)).toBeNull()
    // Later, a colleague moves it to Beta.
    await arrives(client, { projectId: 'b' })
    expect(await screen.findByText(/Someone moved this document while you had it open/)).toBeTruthy()
  })

  it('opens the new place among all documents when the reader is not in its project', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'a', name: 'Alpha' }], channels: [], dms: [] })
    const { client } = renderWithProviders(<DocPageView workspaceId="w" docId="p1" scopeProjectId="a" />, { route: '/w/w/projects/a/docs', path: '/w/:workspaceId/projects/:projectId/docs' })
    await screen.findByRole('heading', { name: 'Plan' })
    await waitFor(() => expect(client.getQueryData(queryKeys.space('w'))).toBeDefined())
    await arrives(client, { projectId: 'c' })
    // Its new Project is not in the reader's list, so the page reads itself again; the link is there after that too.
    await waitFor(() => expect(api.getDoc).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(client.isFetching({ queryKey: queryKeys.doc('p1') })).toBe(0))
    const link = await screen.findByRole('link', { name: 'Open in its new location' })
    expect(link.getAttribute('href')).toBe('/w/w/docs?doc=p1')
  })

  it('opens the project’s own Docs when the reader is in it', async () => {
    const { client } = renderWithProviders(<DocPageView workspaceId="w" docId="p1" scopeProjectId="a" />, { route: '/w/w/projects/a/docs', path: '/w/:workspaceId/projects/:projectId/docs' })
    await screen.findByRole('heading', { name: 'Plan' })
    await arrives(client, { projectId: 'b' })
    const link = await screen.findByRole('link', { name: 'Open in its new location' })
    await waitFor(() => expect(link.getAttribute('href')).toBe('/w/w/projects/b/docs?doc=p1'))
  })
})

describe('Someone else saves while the editor holds no change of its own (UI-1-R-2)', () => {
  it('does not call the newer save its own “Saved”: it says newer content was saved', async () => {
    const { client } = renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    await waitFor(() => expect(document.getElementById('doc-edit-status')!.textContent).toMatch(/^Saved · /))
    await arrives(client, { revisionNo: 4, contentMd: 'Text by another', updatedAt: '2026-12-24T10:00:00Z' })
    await waitFor(() => expect(document.getElementById('doc-edit-status')!.textContent).toMatch(/^Newer content was saved · /))
  })
})
