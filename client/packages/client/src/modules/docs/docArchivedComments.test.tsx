import { cleanup, screen, waitFor, within } from '@testing-library/react'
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
