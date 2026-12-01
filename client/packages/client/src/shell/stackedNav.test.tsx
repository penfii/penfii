import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), listWorkspaces: vi.fn(), getFavorites: vi.fn(), getDocTree: vi.fn(), listPeople: vi.fn() }))
vi.mock('../api', () => ({ api }))
vi.mock('./create', () => ({ useCreate: () => () => undefined }))

import { ContextSidebar } from './ContextSidebar'
import { stackedNavListHeight } from './stackedNav'
import { renderWithProviders } from '../test/renderWithProviders'
import { setViewport } from '../test/viewport'

const doc = (id: string, title: string) => ({ id, title, parentId: null, projectId: null, visibility: 'WORKSPACE', position: 0, updatedAt: '2026-11-30T00:00:00Z', rights: { edit: true, manage: true } })

function mount(path: string, section: 'docs' | 'teams') {
  return renderWithProviders(
    <Routes>
      <Route path="/w/:workspaceId/*" element={<ContextSidebar workspaceId="w" section={section} />} />
    </Routes>,
    { route: path },
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue({ teams: [{ id: 't1', name: 'Platform', archivedAt: null, description: null, departmentId: null }], projects: [], channels: [], dms: [] })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'Ourspace', role: 'MEMBER' }])
  api.getFavorites.mockResolvedValue([])
  api.listPeople.mockResolvedValue([])
  api.getDocTree.mockResolvedValue([doc('d1', 'Launch plan'), doc('d2', 'Meeting notes')])
})
afterEach(cleanup)

describe('open list height where the shell stacks', () => {
  it('keeps 96px of the page in view on a normal screen', () => {
    // 768x1024: the list starts at 125, the nav has 9px under it.
    expect(stackedNavListHeight(1024, 125, 9)).toBe(1024 - 125 - 9 - 96)
  })
  it('gives the list everything visible when that leaves it under 120px', () => {
    // 900x360 with an on-screen keyboard: 200px visible.
    expect(stackedNavListHeight(200, 125, 9)).toBe(88)
    expect(stackedNavListHeight(340, 125, 9)).toBe(206)
    expect(stackedNavListHeight(400, 125, 9)).toBe(266 - 96)
    expect(stackedNavListHeight(300, 125, 9)).toBe(166)
  })
  it('never collapses the list to nothing, even when the bar itself is past the visible bottom', () => {
    expect(stackedNavListHeight(100, 125, 9)).toBe(88)
  })
})

describe('Docs and Teams behind a bar where the shell stacks', () => {
  beforeEach(() => setViewport(820))

  it('opens on the Docs home and folds once a document is chosen, naming it on the bar', async () => {
    mount('/w/w/docs', 'docs')
    const toggle = await screen.findByRole('button', { name: 'Documents: Docs home' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    cleanup()
    mount('/w/w/docs?doc=d1', 'docs')
    const chosen = await screen.findByRole('button', { name: 'Documents: Launch plan' })
    expect(chosen.getAttribute('aria-expanded')).toBe('false')
    expect(screen.getByRole('button', { name: 'New document' })).toBeTruthy()
  })

  it('starts folded on the org chart, opens on demand and closes on Escape back to its toggle', async () => {
    mount('/w/w/directory', 'teams')
    const toggle = await screen.findByRole('button', { name: 'Teams menu: Organization' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const link = screen.getByRole('link', { name: 'All members' })
    act(() => link.focus())
    fireEvent.keyDown(link, { key: 'Escape' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle)
    // Only managers get the "+ New team" on the bar.
    expect(screen.queryByRole('button', { name: 'New team' })).toBeNull()
  })

  it('names the Team being looked at', async () => {
    mount('/w/w/directory/teams/t1', 'teams')
    expect(await screen.findByRole('button', { name: 'Teams menu: Platform' })).toBeTruthy()
  })
})
