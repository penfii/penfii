import { QueryClient } from '@tanstack/react-query'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getRecentVisits: vi.fn() }))
vi.mock('../api', () => ({ api: new Proxy({}, { get: (_, name) => api[name as keyof typeof api] ?? vi.fn().mockResolvedValue([]) }) }))

import { HomePage } from './HomePage'
import { renderWithProviders } from '../test/renderWithProviders'

const space = (dms: unknown[]) => ({ teams: [], projects: [], channels: [], dms })
const chats = () => within(screen.getByRole('region', { name: 'Recent chats' }))
const mount = () => renderWithProviders(<HomePage />, {
  route: '/w/w', path: '/w/:workspaceId',
  // The second try comes long after the test.
  client: new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1_000_000_000 } } }),
})

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

it('shows the direct messages while the visits have no answer yet', async () => {
  api.getSpace.mockResolvedValue(space([{ id: 'd1', conversationId: 'c1', peers: [{ displayName: 'Kim' }], lastMessageAt: '2026-10-03T00:00:00Z', lastMessagePreview: 'hi' }]))
  api.getRecentVisits.mockReturnValue(new Promise(() => undefined))
  mount()
  expect(await screen.findByRole('link', { name: /Kim/ })).toBeTruthy()
})

it('says there is nothing only after the visits were asked for, and waits for one try, not for the next', async () => {
  api.getSpace.mockResolvedValue(space([]))
  let fail: (cause: Error) => void = () => undefined
  api.getRecentVisits.mockReturnValue(new Promise((_, reject) => { fail = reject }))
  const { client } = mount()
  await waitFor(() => expect(client.getQueryData(['space', 'w'])).toBeTruthy())
  expect(chats().queryByText('Nothing yet.')).toBeNull()
  fail(new Error('down'))
  expect(await chats().findByText('Nothing yet.')).toBeTruthy()
  expect(api.getRecentVisits).toHaveBeenCalledTimes(1)
})
