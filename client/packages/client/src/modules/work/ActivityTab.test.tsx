import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getTicketActivity: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ActivityTab } from './ActivityTab'
import { renderWithProviders } from '../../test/renderWithProviders'

const entry = (id: string, via?: string) => ({
  id,
  ticketId: 't1',
  revisionNo: 2,
  activityKind: 'ticket.updated',
  actorUserId: 'u1',
  actorName: 'Alice',
  data: {},
  changes: [],
  occurredAt: '2026-10-27T01:00:00Z',
  ...(via ? { via } : {}),
})

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('activity tab', () => {
  it('marks work done through an MCP client and leaves the person’s own work unmarked', async () => {
    api.getTicketActivity.mockResolvedValue({ items: [entry('a', 'Codex'), entry('b')], nextCursor: null })
    renderWithProviders(<ActivityTab ticketId="t1" />, { route: '/' })
    expect(await screen.findByText('via Codex')).toBeTruthy()
    expect(screen.getAllByText(/Alice/)).toHaveLength(2)
    expect(screen.getAllByText(/^via /)).toHaveLength(1)
  })

  it('shows the reason of a status change as safe Markdown, and nothing for other entries (PFI-106)', async () => {
    const changed = { ...entry('s'), activityKind: 'ticket.status_changed', data: { reason: 'Blocked by **legal** <script>alert(1)</script>' } }
    const other = { ...entry('o'), data: { reason: 'not a status change' } }
    api.getTicketActivity.mockResolvedValue({ items: [changed, other], nextCursor: null })
    renderWithProviders(<ActivityTab ticketId="t1" />, { route: '/' })
    expect((await screen.findByText('legal')).tagName).toBe('STRONG')
    expect(document.querySelectorAll('[data-activity-reason]')).toHaveLength(1)
    expect(document.querySelector('script')).toBeNull()
    expect(screen.queryByText('not a status change')).toBeNull()
  })

  it('offers the change of an entry that changed fields, and of no other (PFI-349)', async () => {
    const changed = { ...entry('c'), changes: [{ field: 'title', from: 'a', to: 'b' }] }
    const commented = { ...entry('n'), activityKind: 'ticket.commented', revisionNo: null }
    api.getTicketActivity.mockResolvedValue({ items: [changed, commented, entry('empty')], nextCursor: null })
    renderWithProviders(<ActivityTab ticketId="t1" />, { route: '/' })
    expect(await screen.findAllByRole('button', { name: 'View this change' })).toHaveLength(1)
  })

  it('names a Ticket the reader cannot read as such, in the dependency line and as an old parent (PFI-306)', async () => {
    const added = { ...entry('d'), activityKind: 'ticket.dependency_added', data: { kind: 'BLOCKS' } }
    const moved = { ...entry('m'), changes: [{ field: 'parent', from: 'a ticket you cannot see', to: null }] }
    api.getTicketActivity.mockResolvedValue({ items: [added, moved], nextCursor: null })
    localStorage.setItem('penfii.locale', 'ko-KR')
    renderWithProviders(<ActivityTab ticketId="t1" />, { route: '/' })
    expect(await screen.findByText('Alice님이 볼 수 없는 티켓을 선행 티켓으로 추가했습니다')).toBeTruthy()
    expect(screen.getByText('볼 수 없는 티켓')).toBeTruthy()
    expect(screen.queryByText(/[?]/)).toBeNull()
  })
})

describe('linking a related Ticket (PFI-362)', () => {
  it('says which Ticket was linked or unlinked, and not which when the reader cannot read it', async () => {
    const related = { ...entry('r'), activityKind: 'ticket.related_added', data: { kind: 'RELATED', predecessorKey: 'FDS-7' } }
    const hidden = { ...entry('h'), activityKind: 'ticket.related_removed', data: { kind: 'RELATED' } }
    api.getTicketActivity.mockResolvedValue({ items: [related, hidden], nextCursor: null })
    localStorage.setItem('penfii.locale', 'en-US')
    renderWithProviders(<ActivityTab ticketId="t1" />, { route: '/' })
    expect(await screen.findByText('Alice linked FDS-7 as a related ticket')).toBeTruthy()
    expect(screen.getByText('Alice unlinked a ticket you cannot see')).toBeTruthy()
  })
})
