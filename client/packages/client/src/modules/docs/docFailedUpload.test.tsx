import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocNode, DocPage } from '@penfii/contracts'

const api = vi.hoisted(() => ({
  getDoc: vi.fn(), getDocTree: vi.fn(), getDocComments: vi.fn(), getDocParticipants: vi.fn(), getDocTemplates: vi.fn(), resolveReferences: vi.fn(),
  referenceCandidates: vi.fn(), serverInfo: vi.fn(), getDocReferences: vi.fn(), me: vi.fn(), getSpace: vi.fn(), recordDocView: vi.fn(),
  getDocVersions: vi.fn(), getFavorites: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocPageView } from './DocPageView'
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

const said = 'To save, retry or remove the files that failed to upload.'

describe('a file that failed to upload while a page is edited', () => {
  it('is named as what stops Save, next to it and where leaving asks, until it is removed', async () => {
    api.createFile.mockRejectedValue(new Error('offline'))
    renderWithProviders(<DocPageView workspaceId="w" docId="p1" />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const box = await screen.findByDisplayValue('Text')
    fireEvent.change(box, { target: { value: 'Text and more' } })
    fireEvent.drop(box, { dataTransfer: { files: [new File(['x'], 'a.txt')], types: ['Files'] } })
    const status = () => document.getElementById('doc-edit-status')!
    await waitFor(() => expect(status().textContent).toBe(said))
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Finish editing' }))
    expect(screen.getByRole('dialog').textContent).toContain(said)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove file: a.txt' }))
    await waitFor(() => expect(status().textContent).not.toBe(said))
    expect(save.disabled).toBe(false)
  })
})
