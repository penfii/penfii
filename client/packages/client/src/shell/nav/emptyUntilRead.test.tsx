import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ops 3-O-2: while a side list is still being read it says "loading", never that there is nothing in it.
const api = vi.hoisted(() => ({ listFavorites: vi.fn(async () => []), listWorkspaces: vi.fn(async () => []) }))
vi.mock('../../api', () => ({ api }))
vi.mock('../create', () => ({ useCreate: () => () => undefined }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { ChatNav } from './ChatNav'
import { ProjectList } from './ProjectNav'

const nothing = { projects: [], channels: [], dms: [], teams: [] }

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('a side list whose space is still loading', () => {
  it('says Chat is loading, and "no channels" only of a list that was read', () => {
    renderWithProviders(<ChatNav workspaceId="w" space={undefined} loading />, { route: '/w/w/chat' })
    expect(screen.queryByText('No channels yet')).toBeNull()
    expect(screen.queryByText('No direct messages yet')).toBeNull()
    expect(screen.getAllByText('Loading').length).toBeGreaterThanOrEqual(2)
    cleanup()
    renderWithProviders(<ChatNav workspaceId="w" space={nothing as never} />, { route: '/w/w/chat' })
    expect(screen.getByText('No channels yet')).toBeTruthy()
    expect(screen.getByText('No direct messages yet')).toBeTruthy()
  })

  it('says nothing of the channels when their read failed (the side list says the failure)', () => {
    renderWithProviders(<ChatNav workspaceId="w" space={undefined} />, { route: '/w/w/chat' })
    expect(screen.queryByText('No channels yet')).toBeNull()
    expect(screen.queryByText('Loading')).toBeNull()
  })

  it('says Projects are loading', () => {
    renderWithProviders(<ProjectList workspaceId="w" apiProjects={undefined} loading />, { route: '/w/w/projects' })
    expect(screen.queryByText('No projects yet')).toBeNull()
    expect(screen.getByText('Loading')).toBeTruthy()
    cleanup()
    renderWithProviders(<ProjectList workspaceId="w" apiProjects={[]} />, { route: '/w/w/projects' })
    expect(screen.getByText('No projects yet')).toBeTruthy()
  })
})
