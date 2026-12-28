import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), listWorkspaces: vi.fn(), getFavorites: vi.fn(), listPeople: vi.fn() }))
vi.mock('../api', () => ({ api }))
vi.mock('./create', () => ({ useCreate: () => () => undefined }))

import { ContextSidebar } from './ContextSidebar'
import { FacesProvider } from '../modules/people/faces'
import { renderWithProviders } from '../test/renderWithProviders'

const channels = (count: number, unread: (index: number) => number = () => 0) =>
  Array.from({ length: count }, (_, index) => ({
    id: `c${String(index)}`,
    conversationId: `conv${String(index)}`,
    name: `chan-${String(index).padStart(3, '0')}`,
    unreadCount: unread(index),
    teamId: null,
    projectId: null,
    visibility: 'PUBLIC',
    joined: true,
  }))

function mount(open: number | null, list = channels(24)) {
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: list, dms: [] })
  const route = open === null ? '/w/w/chat' : `/w/w/c/conv${String(open)}`
  return renderWithProviders(<ContextSidebar workspaceId="w" section="chat" />, { route, path: open === null ? '/w/:workspaceId/chat' : '/w/:workspaceId/c/:conversationId' })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  localStorage.removeItem('penfii.nav.folds')
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'Ourspace', role: 'OWNER' }])
  api.getFavorites.mockResolvedValue([])
})
afterEach(cleanup)

const group = () => screen.getByRole('button', { name: /^Channels/ }).closest('section') as HTMLElement

describe('a long channel list in Chat (PFI-177)', () => {
  it('folded, keeps the open channel after the first rows under a rule, marked as the current page, and counts only what is hidden', async () => {
    mount(17)
    const link = await screen.findByRole('link', { name: /chan-017/ })
    expect(link.getAttribute('aria-current')).toBe('page')
    expect(link.closest('ul')?.classList.contains('tree-pinned')).toBe(true)
    // Ten rows, the open one, and 24 - 10 - 1 hidden.
    const shown = within(group()).getAllByRole('link').filter((item) => /chan-\d+/.test(item.textContent ?? '')).map((item) => item.textContent?.trim())
    expect(shown).toHaveLength(11)
    expect(shown[10]).toContain('chan-017')
    expect(within(group()).getByRole('button', { name: 'Show 13 more channels' })).toBeTruthy()
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('does not repeat the open channel when it is among the first rows, and adds no rule', async () => {
    mount(3)
    await screen.findByRole('link', { name: /chan-003/ })
    expect(group().querySelector('.tree-pinned')).toBeNull()
    expect(screen.getAllByRole('link', { name: /chan-003/ })).toHaveLength(1)
    expect(within(group()).getByRole('button', { name: 'Show 14 more channels' })).toBeTruthy()
  })

  it('with nothing hidden but the open channel offers no empty "show more"', async () => {
    mount(10, channels(11))
    await screen.findByRole('link', { name: /chan-010/ })
    expect(group().querySelector('.tree-pinned')).not.toBeNull()
    expect(within(group()).queryByRole('button', { name: /more channels/ })).toBeNull()
  })

  it('unfolded, gives a filter named for the whole count that takes the focus, narrows the list, lets Esc clear it, and folds back', async () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    mount(17)
    await screen.findByRole('link', { name: /chan-017/ })
    fireEvent.click(within(group()).getByRole('button', { name: 'Show 13 more channels' }))
    const box = await screen.findByRole('searchbox', { name: 'Find among 24 channels' })
    await waitFor(() => expect(document.activeElement).toBe(box))
    // The open channel is brought into view in the bounded list.
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(scrolled.mock.contexts[0]).toBe(screen.getByRole('link', { name: /chan-017/ }))
    expect(within(group()).getAllByRole('link', { name: /chan-\d+/ })).toHaveLength(24)
    expect(group().querySelector('.tree-pinned')).toBeNull()
    fireEvent.change(box, { target: { value: '02' } })
    expect(within(group()).getAllByRole('link', { name: /chan-\d+/ }).map((item) => item.textContent?.trim())).toEqual(['chan-002', 'chan-020', 'chan-021', 'chan-022', 'chan-023'].map((name) => expect.stringContaining(name)))
    fireEvent.change(box, { target: { value: 'nothing like this' } })
    expect(screen.getByText('No channel matches')).toBeTruthy()
    fireEvent.keyDown(box, { key: 'Escape' })
    expect((box as HTMLInputElement).value).toBe('')
    expect(within(group()).getAllByRole('link', { name: /chan-\d+/ })).toHaveLength(24)
    // ArrowDown goes from the filter to the first row.
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    expect(document.activeElement?.closest('a')?.textContent).toContain('chan-000')
    fireEvent.click(within(group()).getByRole('button', { name: 'Show less' }))
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(within(group()).getByRole('button', { name: 'Show 13 more channels' })).toBeTruthy()
  })

  it('a short list has no fold and no filter', async () => {
    mount(2, channels(6))
    await screen.findByRole('link', { name: /chan-002/ })
    expect(within(group()).queryByRole('button', { name: /more channels|Show less/ })).toBeNull()
    expect(screen.queryByRole('searchbox')).toBeNull()
  })

  it('unread channels stay first and are not counted as hidden', async () => {
    mount(null, channels(24, (index) => (index === 20 ? 3 : 0)))
    await screen.findByRole('link', { name: /chan-020/ })
    const names = within(group()).getAllByRole('link', { name: /chan-\d+/ }).map((item) => /chan-\d{3}/.exec(item.textContent ?? '')?.[0])
    expect(names[0]).toBe('chan-020')
    expect(within(group()).getByRole('button', { name: 'Show 14 more channels' })).toBeTruthy()
  })
})

describe('a direct message in the list (PFI-272)', () => {
  it('shows the photo of the one other person, and letters for a group', async () => {
    const peer = (id: string, displayName: string) => ({ id, displayName, username: null })
    api.listPeople.mockResolvedValue(['u1', 'u2'].map((userId) => ({ userId, state: 'ACTIVE', hasAvatar: true, avatarRevision: 3 })))
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [
      { conversationId: 'd1', peers: [peer('u1', 'Alice')], unreadCount: 0, lastMessageAt: null, lastMessagePreview: null },
      { conversationId: 'd2', peers: [peer('u1', 'Alice'), peer('u2', 'Bora')], unreadCount: 0, lastMessageAt: null, lastMessagePreview: null },
    ] })
    renderWithProviders(<FacesProvider workspaceId="w"><ContextSidebar workspaceId="w" section="chat" /></FacesProvider>, { route: '/w/w/chat', path: '/w/:workspaceId/chat' })
    const one = await screen.findByRole('link', { name: 'Alice' })
    await waitFor(() => expect(one.querySelector('img')?.getAttribute('src')).toBe('/v1/users/u1/avatar?v=3'))
    const group = screen.getByRole('link', { name: 'Alice, Bora' })
    expect(group.querySelector('img')).toBeNull()
    expect(group.querySelector('.avatar')?.textContent).toBe('A')
  })
})
