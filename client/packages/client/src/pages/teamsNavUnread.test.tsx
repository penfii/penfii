import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// ops 3-O-2: "you are in no team" is not said while the teams are still being read, though the people already are.
const api = vi.hoisted(() => ({
  getSpace: vi.fn(() => new Promise<never>(() => undefined)),
  listPeople: vi.fn(async () => []),
  listFavorites: vi.fn(async () => []),
  me: vi.fn(async () => ({ id: 'me' })),
  listWorkspaces: vi.fn(async () => []),
}))
vi.mock('../api', () => ({ api }))

import { renderWithProviders } from '../test/renderWithProviders'
import { TeamsNav } from './TeamsNav'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('My teams while the space is loading', () => {
  it('says loading, not that there are none', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    const { client } = renderWithProviders(<TeamsNav workspaceId="w" />, { route: '/w/w/directory' })
    await waitFor(() => expect(client.getQueryCache().findAll().some((query) => query.queryKey.includes('people') && query.state.status === 'success')).toBe(true))
    expect(screen.queryByText(/소속된 팀이 없습니다/)).toBeNull()
    expect(screen.getByText('불러오는 중')).toBeTruthy()
  })
})
