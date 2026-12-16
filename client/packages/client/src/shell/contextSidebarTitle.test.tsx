import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn() }))
vi.mock('../api', () => ({ api }))
vi.mock('./create', () => ({ useCreate: () => () => undefined }))

import { ContextSidebar } from './ContextSidebar'
import { renderWithProviders } from '../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [{ id: 'c1', conversationId: 'conv1', name: 'general', unreadCount: 0, teamIds: [], isPrivate: false }], dms: [] })
})
afterEach(cleanup)

// A11-17: the side list's title (the section's or the project's name) is not a heading: it came before the page's first-level
// heading in the reading order (axe: the outline began with an h2). The list is a region that carries the title as its name.
describe('the side list\'s title', () => {
  it('is the name of its region, not a heading', async () => {
    renderWithProviders(<ContextSidebar workspaceId="w" section="chat" />, { route: '/w/w/chat', path: '/w/:workspaceId/chat' })
    await screen.findByText('general')
    const side = document.querySelector('aside#workspace-nav') as HTMLElement
    expect(side.querySelector('.nav-head h1, .nav-head h2, .nav-head h3')).toBeNull()
    const name = side.getAttribute('aria-label') ?? ''
    expect(name).not.toBe('')
    expect(side.querySelector('.nav-head')!.textContent).toContain(name)
    expect(screen.getByRole('complementary', { name })).toBe(side)
  })
})
