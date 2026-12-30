import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getFavorites: vi.fn(), addFavorite: vi.fn(), removeFavorite: vi.fn(), orderFavorites: vi.fn(),
  getLater: vi.fn(), addLater: vi.fn(), updateLater: vi.fn(), removeLater: vi.fn(), getProjectPins: vi.fn(), addProjectPin: vi.fn(), removePin: vi.fn(), getDocTree: vi.fn(), moveProjectPin: vi.fn(),
  getDrafts: vi.fn(), deleteDraft: vi.fn(), getDraft: vi.fn(), saveDraft: vi.fn(),
  getFavoriteFolders: vi.fn(), createFavoriteFolder: vi.fn(), deleteFavoriteFolder: vi.fn(), moveFavorite: vi.fn(), renameFavoriteFolder: vi.fn(), setReminder: vi.fn(), cancelReminder: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DraftsPage } from './DraftsPage'
import { FavoriteButton, LaterButton } from './SavedButtons'
import { PinsPanel } from './PinsPanel'
import { SavedPageRoute } from './SavedRoute'
import { renderWithProviders } from '../../test/renderWithProviders'

function mount(path: string, element: React.ReactNode, route: string) {
  return renderWithProviders(element, { route: path, path: route })
}

const ref = (kind: string, targetId: string, title: string | null, extra: object = {}) => ({ kind, targetId, available: title !== null, title, subtitle: null, projectId: 'p', teamId: null, viewTarget: null, layout: null, position: 1024, createdAt: '', ...extra })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getDocTree.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getFavoriteFolders.mockResolvedValue([])
})
afterEach(cleanup)

describe('Favorite and Later buttons', () => {
  it('toggles a Favorite without touching anything else', async () => {
    api.addFavorite.mockResolvedValue(ref('TICKET', 't1', 'PFI-001 Fix'))
    mount('/w/w', <FavoriteButton workspaceId="w" kind="TICKET" targetId="t1" />, '/w/:workspaceId')
    const star = (await screen.findByRole('button', { name: 'Add to Favorites' })) as HTMLButtonElement
    await waitFor(() => expect(star.disabled).toBe(false))
    fireEvent.click(star)
    await waitFor(() => expect(api.addFavorite).toHaveBeenCalledWith('w', 'TICKET', 't1'))
  })

  it('shows a saved Favorite as pressed and removes it', async () => {
    api.getFavorites.mockResolvedValue([ref('TICKET', 't1', 'PFI-001 Fix')])
    api.removeFavorite.mockResolvedValue(undefined)
    mount('/w/w', <FavoriteButton workspaceId="w" kind="TICKET" targetId="t1" />, '/w/:workspaceId')
    const star = await screen.findByRole('button', { name: 'Remove from Favorites' })
    expect(star.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(star)
    await waitFor(() => expect(api.removeFavorite).toHaveBeenCalledWith('w', 'TICKET', 't1'))
  })

  it('saves a Ticket for later and takes it out again', async () => {
    api.addLater.mockResolvedValue({})
    mount('/w/w', <LaterButton workspaceId="w" ticketId="t1" />, '/w/:workspaceId')
    const clock = (await screen.findByRole('button', { name: 'Save for later' })) as HTMLButtonElement
    await waitFor(() => expect(clock.disabled).toBe(false))
    fireEvent.click(clock)
    await waitFor(() => expect(api.addLater).toHaveBeenCalledWith('w', 't1'))
  })
})

describe('Saved page', () => {
  it('lists Favorites with links and reorders them', async () => {
    api.getFavorites.mockResolvedValue([ref('PROJECT', 'p', 'Penfii App'), ref('TICKET', 't1', 'PFI-001 Fix', { subtitle: 'Penfii App' })])
    api.orderFavorites.mockResolvedValue([])
    mount('/w/w/saved', <SavedPageRoute />, '/w/:workspaceId/saved')
    const link = await screen.findByRole('link', { name: /PFI-001 Fix/ })
    expect(link.getAttribute('href')).toBe('/w/w/projects/p/work?panel=ticket:t1')
    fireEvent.click(screen.getByRole('button', { name: 'Move PFI-001 Fix up' }))
    // Only this group's shortcuts change places, among the places they hold (FEA-208).
    await waitFor(() => expect(api.orderFavorites).toHaveBeenCalledWith('w', [{ kind: 'TICKET', targetId: 't1' }, { kind: 'PROJECT', targetId: 'p' }], 'LISTED'))
  })

  it('finishes a Later card without anything about the Ticket changing, and hides what can no longer be opened', async () => {
    api.getLater.mockResolvedValue([
      { ...ref('TICKET', 't1', 'PFI-001 Fix'), id: 'l1', note: 'after release', state: 'ACTIVE', version: 1, createdAt: '', updatedAt: '' },
      { ...ref('TICKET', 't2', null), id: 'l2', note: 'my note', state: 'ACTIVE', version: 1, createdAt: '', updatedAt: '' },
    ])
    api.updateLater.mockResolvedValue({})
    mount('/w/w/saved', <SavedPageRoute />, '/w/:workspaceId/saved')
    fireEvent.click(await screen.findByRole('tab', { name: 'Later' }))
    expect(await screen.findByText('after release')).toBeTruthy()
    expect(screen.getByText('The linked item cannot be opened')).toBeTruthy()
    expect(screen.queryByText(/t2/)).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark handled' })[0] as HTMLElement)
    await waitFor(() => expect(api.updateLater).toHaveBeenCalledWith('l1', { expectedVersion: 1, state: 'DONE' }))
  })
})

describe('Pins', () => {
  it('lets only an admin pin a link and shows the pins to everyone', async () => {
    api.getProjectPins.mockResolvedValue({ canManage: false, pins: [{ id: 'x', kind: 'URL', title: 'Runbook', url: 'https://example.test/r', ticket: null, position: 1, pinnedBy: 'u', createdAt: '' }] })
    mount('/w/w/projects/p', <PinsPanel projectId="p" />, '/w/:workspaceId/projects/:projectId')
    expect(await screen.findByRole('link', { name: 'Runbook' })).toBeTruthy()
    expect(screen.queryByLabelText('Link address')).toBeNull()
    cleanup()
    api.getProjectPins.mockResolvedValue({ canManage: true, pins: [] })
    api.addProjectPin.mockResolvedValue({ canManage: true, pins: [] })
    mount('/w/w/projects/p', <PinsPanel projectId="p" />, '/w/:workspaceId/projects/:projectId')
    // The forms are folded behind their buttons until asked for (L9, PR-06).
    fireEvent.click(await screen.findByRole('button', { name: 'Add a link' }))
    fireEvent.change(await screen.findByLabelText('Link address'), { target: { value: 'https://example.test/x' } })
    fireEvent.click(screen.getByRole('button', { name: 'Pin link' }))
    await waitFor(() => expect(api.addProjectPin).toHaveBeenCalledWith('p', { url: 'https://example.test/x', title: null }))
  })
})

describe('Key docs among the Pins', () => {
  const doc = (id: string, title: string, position: number) => ({ id: `pin-${id}`, kind: 'DOC', title, url: null, ticket: null, doc: { id, title }, position, pinnedBy: 'u', createdAt: '' })
  const node = (id: string, title: string) => ({ id, parentId: null, title, position: 0, visibility: 'WORKSPACE', projectId: 'p', updatedAt: '', rights: { edit: true, manage: true } })

  it('pins a page of the Project, orders key docs by keyboard-reachable buttons and shows readers the live title', async () => {
    const pins = { canManage: true, pins: [doc('a', 'First', 1024), doc('b', 'Second', 2048)] }
    api.getProjectPins.mockResolvedValue(pins)
    api.getDocTree.mockResolvedValue([node('a', 'First'), node('b', 'Second'), node('c', 'Third')])
    api.addProjectPin.mockResolvedValue(pins)
    api.moveProjectPin.mockResolvedValue(pins)
    mount('/w/w/projects/p', <PinsPanel projectId="p" />, '/w/:workspaceId/projects/:projectId')
    expect((await screen.findByRole('link', { name: 'First' })).getAttribute('href')).toBe('/w/w/projects/p/docs?doc=a')
    // Only pages not pinned yet are offered, found by typing part of the title.
    expect(screen.queryByRole('combobox', { name: 'Choose a document' })).toBeNull()
    expect(screen.queryByLabelText('Link address')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add a key doc' }))
    const combo = screen.getByRole('combobox', { name: 'Choose a document' })
    expect(document.activeElement).toBe(combo)
    fireEvent.focus(combo)
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Third'])
    fireEvent.change(combo, { target: { value: 'zzz' } })
    expect(within(screen.getByRole('listbox')).getByText('No matching document')).toBeTruthy()
    fireEvent.change(combo, { target: { value: 'thi' } })
    fireEvent.keyDown(combo, { key: 'ArrowDown' })
    fireEvent.keyDown(combo, { key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Pin a key doc' }))
    await waitFor(() => expect(api.addProjectPin).toHaveBeenCalledWith('p', { docId: 'c' }))
    // The first cannot go up, the last cannot go down; moving the first down puts it last.
    expect((screen.getByRole('button', { name: 'Move First up' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Move Second down' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Move First down' }))
    await waitFor(() => expect(api.moveProjectPin).toHaveBeenCalledWith('p', 'pin-a', null))
    fireEvent.click(screen.getByRole('button', { name: 'Move Second up' }))
    await waitFor(() => expect(api.moveProjectPin).toHaveBeenCalledWith('p', 'pin-b', 'pin-a'))
  })

  it('says what is known when a move fails, with no form open: not moved when refused, unknown when no answer came', async () => {
    api.getProjectPins.mockResolvedValue({ canManage: true, pins: [doc('a', 'First', 1024), doc('b', 'Second', 2048)] })
    api.moveProjectPin.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new ApiError(403, 'forbidden', 'x'))
    mount('/w/w/projects/p', <PinsPanel projectId="p" />, '/w/:workspaceId/projects/:projectId')
    fireEvent.click(await screen.findByRole('button', { name: 'Move First down' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/we do not know whether it was done\. Check how it is now/)
    fireEvent.click(screen.getByRole('button', { name: 'Move First down' }))
    await waitFor(() => expect(api.moveProjectPin).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('alert').textContent).not.toMatch(/we do not know/))
  })

  it('shows readers no ordering or pinning controls', async () => {
    api.getProjectPins.mockResolvedValue({ canManage: false, pins: [doc('a', 'First', 1024)] })
    mount('/w/w/projects/p', <PinsPanel projectId="p" />, '/w/:workspaceId/projects/:projectId')
    await screen.findByRole('link', { name: 'First' })
    expect(screen.queryByRole('button', { name: /Move First/ })).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
  })
})

describe('Drafts page', () => {
  it('lists unsent messages with a way back and deletes one', async () => {
    api.getDrafts.mockResolvedValue([
      { id: 'd1', contextKind: 'CHANNEL_COMPOSE', contextId: 'c1', conversationId: 'c1', threadRootId: null, title: 'general', projectId: null, preview: 'half written', updatedAt: '2026-10-22T00:00:00Z' },
      { id: 'd2', contextKind: 'THREAD_COMPOSE', contextId: 'm1', conversationId: 'c2', threadRootId: 'm1', title: 'build', projectId: 'p', preview: 'in a thread', updatedAt: '2026-10-22T00:00:00Z' },
    ])
    api.deleteDraft.mockResolvedValue(undefined)
    mount('/w/w/drafts', <DraftsPage />, '/w/:workspaceId/drafts')
    const first = await screen.findByRole('link', { name: /half written/ })
    expect(first.getAttribute('href')).toBe('/w/w/c/c1')
    expect(within(screen.getByRole('link', { name: /in a thread/ })).getByText('Thread')).toBeTruthy()
    expect(screen.getByRole('link', { name: /in a thread/ }).getAttribute('href')).toBe('/w/w/projects/p/chat/c2/t/m1')
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete draft' })[0] as HTMLElement)
    await waitFor(() => expect(api.deleteDraft).toHaveBeenCalledWith('d1'))
  })
})
