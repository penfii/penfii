import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'

const api = vi.hoisted(() => ({ updateTicket: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { useTicketEditor } from './useTicketEditor'

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value })
  act(() => { window.dispatchEvent(new Event(value ? 'online' : 'offline')) })
}

const ticket = { id: 't1', projectId: 'p1', revisionNo: 3 } as Ticket

function editor() {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(() => useTicketEditor(ticket), { wrapper })
}

afterEach(() => { setOnline(true); vi.clearAllMocks() })

describe('ticket edits refused offline (SI-11)', () => {
  it('a change refused offline is no failure once the connection is back', async () => {
    api.updateTicket.mockRejectedValueOnce(new ApiError(0, 'offline', 'You are offline'))
    const { result } = editor()
    setOnline(false)
    await act(async () => { await result.current.save({ priority: 'HIGH' }) })
    expect(result.current.failure).toBe('save')
    setOnline(true)
    await waitFor(() => expect(result.current.failure).toBeNull())
  })

  it('a failure the server gave stays after reconnecting', async () => {
    api.updateTicket.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom'))
    const { result } = editor()
    await act(async () => { await result.current.save({ priority: 'HIGH' }) })
    setOnline(false)
    setOnline(true)
    expect(result.current.failure).toBe('save')
  })
})
