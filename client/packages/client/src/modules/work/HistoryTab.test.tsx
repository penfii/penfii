import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { RevisionSummary } from '@penfii/contracts'
import { useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fixtureTicket } from './testFixtures'

const api = vi.hoisted(() => ({ getTicketRevisions: vi.fn(), getTicketRevision: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { HistoryTab } from './HistoryTab'
import { renderWithProviders } from '../../test/renderWithProviders'

const revision = (revisionNo: number): RevisionSummary => ({
  revisionNo, actorUserId: 'u', actorName: 'Kim', recordedAt: '2026-12-01T09:00:00Z', restoreSourceRevisionNo: null, changedFields: ['title'],
})
const Address = () => <output>{useLocation().search}</output>

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

// After a backup was restored a Ticket's revision is ahead of its history until the next edit (PFI-294).
it.each([
  ['the row of the current revision', [500_003, 3, 2], 500_003],
  ['the newest row when the current revision has none', [3, 2], 3],
])('marks %s as current, and every row opens its version in the history window', async (_, revisions, current) => {
  api.getTicketRevisions.mockResolvedValue({ items: revisions.map(revision), nextBefore: null })
  renderWithProviders(<><HistoryTab ticket={fixtureTicket({ id: 'a', revisionNo: 500_003 })} /><Address /></>, { route: '/' })
  const rows = await screen.findAllByRole('listitem')
  expect(rows.map((row) => within(row).queryByText('Current') !== null)).toEqual(revisions.map((number) => number === current))
  await act(async () => { fireEvent.click(within(rows[1]!).getByRole('button', { name: `Open v${String(revisions[1])}` })) })
  expect(screen.getByRole('status').textContent).toBe(`?history=${String(revisions[1])}`)
  expect(api.getTicketRevision).not.toHaveBeenCalled()
})
