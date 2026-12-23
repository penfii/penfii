import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getDocTree: vi.fn(), getDocTemplates: vi.fn(), getDocHome: vi.fn(), getDocRecent: vi.fn(), getDocActivity: vi.fn(),
  getFavorites: vi.fn(), getDocProjectConflicts: vi.fn(), me: vi.fn(), getSpace: vi.fn(), listWorkspaces: vi.fn(), getProjectPins: vi.fn(),
  createDoc: vi.fn(), saveDoc: vi.fn(), resolveReferences: vi.fn(), referenceCandidates: vi.fn(), serverInfo: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { ApiError } from '@penfii/api-client'
import { claimTab } from '../../app/tabDrafts'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DocsScreen } from './DocsScreen'

const OLD = 'penfii.doc.newDraft.v1:u1:w'
const OLD_ATTEMPT = 'penfii.doc.newAttempt.v1:u1:w'
const draftKey = (tab: string) => `penfii.doc.newDraft.v1:u1:w:${tab}`
const kept = (title: string, markdown: string, savedAt: number) => JSON.stringify({ v: 2, title, markdown, savedAt })
const request = (title: string, contentMd: string) => JSON.stringify({
  title, parentId: null, projectId: null, visibility: 'WORKSPACE', scopeProjectId: null, scopeTeamId: null, contentMd,
})
const made = { id: 'n', title: 'Sent', revisionNo: 1, createdRevisionNo: 1 }

beforeEach(async () => {
  localStorage.setItem('penfii.locale', 'en-US')
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
  Object.values(api).forEach((fn) => fn.mockReset())
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Kim' })
  api.getDocTree.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getSpace.mockResolvedValue({ projects: [], teams: [] })
  api.getDocProjectConflicts.mockResolvedValue([])
  api.getDocHome.mockResolvedValue({ projects: [], unassigned: null })
  api.getDocRecent.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.resolveReferences.mockResolvedValue([])
  api.referenceCandidates.mockResolvedValue({ tickets: [], docs: [] })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.createDoc.mockResolvedValue(made)
})
afterEach(cleanup)

const mount = (route = '/w/w/docs') => renderWithProviders(<DocsScreen />, { route, path: '/w/:workspaceId/docs' })
const titleBox = () => screen.findByRole<HTMLInputElement>('textbox', { name: 'Title (required)' })
const continueCard = async () => fireEvent.click(await screen.findByRole('button', { name: 'Continue' }))
async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Save and create' }))
}

describe('new-Doc drafts across tabs (PFI-245)', () => {
  it('asks before a closed tab’s draft is opened from the draft address, and “start new” does not open the next one', async () => {
    localStorage.setItem(draftKey('gone1'), kept('Older', 'a', 1))
    localStorage.setItem(draftKey('gone2'), kept('Newer', 'b', 2))
    mount('/w/w/docs?draft=1')
    const ask = await screen.findByRole('dialog', { name: 'You have a document in progress' })
    expect(within(ask).getByText('This browser holds 1 more new document draft(s).')).toBeTruthy()
    expect(localStorage.getItem(draftKey('me'))).toBeNull()
    fireEvent.click(within(ask).getByRole('button', { name: 'Discard and start new' }))
    expect((await titleBox()).value).toBe('')
    expect(localStorage.getItem(draftKey('gone2'))).toBeNull()
    expect(localStorage.getItem(draftKey('gone1'))).toBe(kept('Older', 'a', 1))
  })

  it('moves a closed tab’s draft only when asked to continue', async () => {
    localStorage.setItem(draftKey('gone'), kept('Left behind', 'body', 1))
    mount()
    await screen.findByText(/Left behind/)
    expect(localStorage.getItem(draftKey('gone'))).not.toBeNull()
    await continueCard()
    expect((await titleBox()).value).toBe('Left behind')
    expect(localStorage.getItem(draftKey('gone'))).toBeNull()
    expect(localStorage.getItem(draftKey('me'))).not.toBeNull()
  })

  it('leaves the draft of an open tab with it', async () => {
    const close = (navigator.locks as unknown as { open: (name: string) => () => void }).open('penfii.tab:other')
    localStorage.setItem(draftKey('other'), kept('Being written', 'x', 1))
    mount('/w/w/docs?draft=1')
    expect((await titleBox()).value).toBe('')
    fireEvent.change(await titleBox(), { target: { value: 'Mine' } })
    expect(localStorage.getItem(draftKey('other'))).toBe(kept('Being written', 'x', 1))
    close()
  })

  it('moves a draft of the earlier version with its request, and says so when the old tab writes on', async () => {
    localStorage.setItem(OLD, kept('Sent', 'text', 1))
    localStorage.setItem(OLD_ATTEMPT, JSON.stringify({ key: 'k1', request: request('Sent', 'text') }))
    mount()
    expect(await screen.findByText(/written before the update/)).toBeTruthy()
    await continueCard()
    expect((await titleBox()).value).toBe('Sent')
    expect(localStorage.getItem(OLD)).toBeNull()
    expect(localStorage.getItem(OLD_ATTEMPT)).toBeNull()
    expect(JSON.parse(localStorage.getItem(draftKey('me')) ?? '{}').attempt).toEqual({ key: 'k1', request: request('Sent', 'text'), unverified: true })
    expect(screen.queryByText(/A tab of the earlier version/)).toBeNull()
    act(() => {
      localStorage.setItem(OLD, kept('Sent', 'typed on in the old tab', 2))
      window.dispatchEvent(new StorageEvent('storage', { key: OLD, newValue: localStorage.getItem(OLD) }))
    })
    expect(await screen.findByText(/A tab of the earlier version/)).toBeTruthy()
    expect(localStorage.getItem(OLD)).toContain('typed on in the old tab')
    expect(localStorage.getItem(draftKey('me'))).toContain('"markdown":"text"')
  })

  it('does not change a page on its own when a moved request differs from what is saved now', async () => {
    localStorage.setItem(OLD, kept('Sent', 'newer text', 1))
    localStorage.setItem(OLD_ATTEMPT, JSON.stringify({ key: 'k1', request: request('Sent', 'text') }))
    mount()
    await continueCard()
    await titleBox()
    await save()
    expect(await screen.findByRole('button', { name: 'Open that page' })).toBeTruthy()
    expect(api.createDoc).toHaveBeenCalledWith('w', JSON.parse(request('Sent', 'text')), 'k1')
    expect(api.saveDoc).not.toHaveBeenCalled()
  })

  it('makes one page when the move was interrupted and both copies are saved', async () => {
    localStorage.setItem(OLD, kept('Sent', 'text', 1))
    localStorage.setItem(OLD_ATTEMPT, JSON.stringify({ key: 'k1', request: request('Sent', 'text') }))
    const remove = Storage.prototype.removeItem
    const stopped = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) {
      if (key === OLD || key === OLD_ATTEMPT) throw new Error('closed before the removal')
      remove.call(this, key)
    })
    mount()
    await continueCard()
    await titleBox()
    stopped.mockRestore()
    expect(localStorage.getItem(OLD)).not.toBeNull()
    await save()
    await waitFor(() => expect(localStorage.getItem(draftKey('me'))).toBeNull())
    cleanup()

    mount()
    await continueCard()
    await titleBox()
    await save()
    await waitFor(() => expect(api.createDoc).toHaveBeenCalledTimes(2))
    expect(api.createDoc.mock.calls.map((call) => call[2])).toEqual(['k1', 'k1'])
    expect(api.saveDoc).not.toHaveBeenCalled()
  })

  it('keeps an unanswered request when the text is emptied, so the next save makes no second page', async () => {
    api.createDoc.mockRejectedValueOnce(new ApiError(0, 'network', 'offline')).mockResolvedValue(made)
    mount('/w/w/docs?draft=1')
    fireEvent.change(await titleBox(), { target: { value: 'Sent' } })
    await save()
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Keep writing' }))
    fireEvent.change(await titleBox(), { target: { value: '' } })
    expect(JSON.parse(localStorage.getItem(draftKey('me')) ?? '{}').attempt?.key).toBe(api.createDoc.mock.calls[0]![2])
    cleanup()

    mount('/w/w/docs?draft=1')
    fireEvent.change(await titleBox(), { target: { value: 'Sent' } })
    await save()
    await waitFor(() => expect(api.createDoc).toHaveBeenCalledTimes(2))
    expect(api.createDoc.mock.calls[1]![2]).toBe(api.createDoc.mock.calls[0]![2])
  })

  it('does not discard text the other tab wrote after the draft was offered', async () => {
    localStorage.setItem(draftKey('gone'), kept('Offered', 'a', 1))
    mount()
    await screen.findByText(/Offered/)
    localStorage.setItem(draftKey('gone'), kept('Offered and more', 'a', 2))
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    const confirm = screen.queryByRole('dialog')
    if (confirm) fireEvent.click(within(confirm).getByRole('button', { name: 'Discard' }))
    expect(await screen.findByText(/Offered and more/)).toBeTruthy()
    expect(localStorage.getItem(draftKey('gone'))).toBe(kept('Offered and more', 'a', 2))
  })

  it('counts a draft of the earlier version once', async () => {
    localStorage.setItem(OLD, kept('Sent', 'text', 1))
    mount('/w/w/docs?draft=1')
    const ask = await screen.findByRole('dialog', { name: 'You have a document in progress' })
    expect(within(ask).queryByText(/more new document draft/)).toBeNull()
  })

  it('keeps what is on screen when storage is full and the person continues this tab’s own draft', async () => {
    renderWithProviders(<DocsScreen withTree />, { route: '/w/w/docs?draft=1', path: '/w/:workspaceId/docs' })
    fireEvent.change(await titleBox(), { target: { value: 'Stored' } })
    const set = Storage.prototype.setItem
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, raw: string) {
      if (key === draftKey('me')) throw new Error('quota')
      set.call(this, key, raw)
    })
    fireEvent.change(await titleBox(), { target: { value: 'Stored, then more' } })
    fireEvent.click((await screen.findAllByRole('button', { name: /New document/ }))[0]!)
    const ask = await screen.findByRole('dialog', { name: 'You have a document in progress' })
    fireEvent.click(within(ask).getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((await titleBox()).value).toBe('Stored, then more')
    full.mockRestore()
  })

  it('does not stay on Loading when the place of a continued draft cannot be checked', async () => {
    // Started under a page: where it belongs is checked against the tree before it opens.
    const under = JSON.stringify({ ...JSON.parse(kept('Left behind', 'body', 1)), context: { parentId: 'p1', projectId: null } })
    localStorage.setItem(draftKey('gone'), under)
    mount('/w/w/docs?draft=1')
    const ask = await screen.findByRole('dialog', { name: 'You have a document in progress' })
    api.getDocTree.mockRejectedValue(new ApiError(0, 'network', 'offline'))
    fireEvent.click(within(ask).getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText(/The draft could not be opened/)).toBeTruthy()
    expect(screen.queryByText('Loading…')).toBeNull()
    // It is kept, as this tab's own.
    expect(localStorage.getItem(draftKey('me'))).toBe(under)
  })
})
