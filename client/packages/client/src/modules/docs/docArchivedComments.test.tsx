import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocPage } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  me: vi.fn(), getDoc: vi.fn(), getDocTree: vi.fn(), getDocComments: vi.fn(), getDocTemplates: vi.fn(), resolveReferences: vi.fn(),
  referenceCandidates: vi.fn(), serverInfo: vi.fn(), getDocReferences: vi.fn(), getSpace: vi.fn(), listPeople: vi.fn(), recordDocView: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocPageView } from './DocPageView'
import { keepEdit, keptEditBase } from '../../app/keptEdit'
import { renderWithProviders } from '../../test/renderWithProviders'
import { queries } from '../../data/queries'

const at = '2026-12-01T00:00:00Z'
const page = (over: Partial<DocPage>): DocPage => ({
  id: 'p1', workspaceId: 'w', projectId: null, parentId: null, title: 'Notes', visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, position: 1,
  contentMd: 'start', revisionNo: 3, latestVersionNo: 2, hasUnversionedChanges: true, materializedAt: '', updatedAt: at, updatedBy: null, createdBy: 'u1',
  liveEditing: false, myRole: 'MANAGER', rights: { edit: false, manage: false }, ...over,
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getDocTree.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  api.resolveReferences.mockResolvedValue([])
  api.listPeople.mockResolvedValue([])
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getDocReferences.mockResolvedValue({ items: [], nextCursor: null, count: 0 })
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'pr', name: 'Old', teamIds: [], canManage: true, archivedAt: at }], channels: [], dms: [] })
  api.getDocComments.mockResolvedValue({ items: [{ id: 'c1', authorId: 'u1', authorName: 'Alice', bodyMd: 'saved comment', createdAt: at, editedAt: null, version: 1, attachments: [] }], nextCursor: null })
})
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks() })

// The server refuses every change of a page filed in, or shared with the people of, an archived Project.
describe('a Doc comment\'s kept edit in an archived Project (PFI-255)', () => {
  it.each([{ projectId: 'pr' }, { scopeProjectId: 'pr' }])('is only shown, to copy or discard: %o', async (where) => {
    api.getDoc.mockResolvedValue(page(where))
    keepEdit(keptEditBase('u1', 'doc-comment', 'c1'), { text: 'Kept comment', initial: 'saved comment', version: 1 })
    renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    const offer = await screen.findByRole('group', { name: 'You have an edit that was not saved' })
    await waitFor(() => expect(within(offer).getByRole('textbox')).toHaveProperty('value', 'Kept comment'))
    expect(within(offer).queryByRole('button', { name: 'Continue editing' })).toBeNull()
  })
})

// The box goes with the archiving, and what was being written in it stays, to be copied (PFI-299).
describe('a new Doc comment and an archived Project', () => {
  const space = (archivedAt: string | null) => ({ teams: [], projects: [{ id: 'pr', name: 'Old', teamIds: [], canManage: true, archivedAt }], channels: [], dms: [] })
  const view = () => renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })

  it('has no box in an archived Project', async () => {
    api.getDoc.mockResolvedValue(page({ projectId: 'pr' }))
    view()
    expect(await screen.findByText('This Project is archived. It is read-only.')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: /^Write a comment/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })

  it('keeps what was being typed when the Project is archived, and gives it back to the box afterwards', async () => {
    api.getDoc.mockResolvedValue(page({ projectId: 'pr' }))
    api.getSpace.mockResolvedValue(space(null))
    const { client } = view()
    const box = await screen.findByRole('textbox', { name: /^Write a comment/ })
    fireEvent.change(box, { target: { value: 'half written' } })

    api.getSpace.mockResolvedValue(space(at))
    await act(() => client.invalidateQueries())
    const kept = await screen.findByRole('textbox', { name: 'Your comment' })
    expect(kept).toHaveProperty('value', 'half written')
    expect(kept).toHaveProperty('readOnly', true)
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()

    api.getSpace.mockResolvedValue(space(null))
    await act(() => client.invalidateQueries())
    expect(await screen.findByRole('textbox', { name: /^Write a comment/ })).toHaveProperty('value', 'half written')
  })
})

// A Project in the trash is in no list: the page takes its state and name from its own answer (PFI-299).
describe('a Doc whose Project is in the trash', () => {
  const view = () => renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
  const trashed = (name: string | null) => page({ projectId: 'pr', visibility: 'PROJECT', scopeProjectId: 'pr', projects: [{ id: 'pr', state: 'TRASHED', name }] })
  beforeEach(() => api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] }))

  it('gives the reason, takes no comment and names the Project', async () => {
    api.getDoc.mockResolvedValue(trashed('Harbor'))
    view()
    expect(await screen.findByText('The Project is in the trash, so you can only read this document.')).toBeTruthy()
    expect(screen.getByText('The Project is in the trash, so nothing can be commented here.')).toBeTruthy()
    expect(screen.queryByRole('textbox', { name: /^Write a comment/ })).toBeNull()
    expect(screen.getAllByText(/Harbor/).length).toBeGreaterThan(0)
    // The server refuses to note a visit there.
    expect(api.recordDocView).not.toHaveBeenCalled()
  })

  it('says only "Project" to someone who is not told the name', async () => {
    api.getDoc.mockResolvedValue(trashed(null))
    view()
    expect(await screen.findByText('The Project is in the trash, so nothing can be commented here.')).toBeTruthy()
    expect(screen.queryByText(/Harbor/)).toBeNull()
  })

  it('reads the page again when the Project leaves the list while it is open', async () => {
    api.getDoc.mockResolvedValue(page({ projectId: 'pr', rights: { edit: true, manage: false }, projects: [{ id: 'pr', state: 'ACTIVE', name: 'Old' }] }))
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'pr', name: 'Old', teamIds: [], canManage: true, archivedAt: null }], channels: [], dms: [] })
    const { client } = view()
    expect(await screen.findByRole('button', { name: 'Edit' })).toBeTruthy()
    fireEvent.change(await screen.findByRole('textbox', { name: /^Write a comment/ }), { target: { value: 'half written' } })

    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
    api.getDoc.mockResolvedValue(trashed('Old'))
    // Only the space list is read again here, as the event that brings the change does.
    await act(() => client.invalidateQueries({ queryKey: queries.space('w').queryKey }))
    expect(await screen.findByText('The Project is in the trash, so you can only read this document.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Your comment' })).toHaveProperty('value', 'half written')
    expect(screen.getByText('This comment was not sent. You can post it once the Project is restored.')).toBeTruthy()
  })
})
