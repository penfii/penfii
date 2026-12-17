import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureStates, fixtureTicket as ticket } from './testFixtures'
import { TicketCard } from './TicketCard'
import { renderWithProviders } from '../../test/renderWithProviders'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ getFavorites: vi.fn(), listLabelGroups: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  api.getFavorites.mockResolvedValue([])
  api.listLabelGroups.mockResolvedValue([])
})

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

function card(labels: Array<{ id: string; name: string; color: string | null; groupId?: string }>) {
  renderWithProviders(
    <TicketCard
      ticket={ticket({ id: 'a', key: 'PFI-001', title: 'Login page', assigneeName: 'John Park', labels })}
      state={fixtureStates[0]}
      selected={false}
      moving={false}
      draggable={false}
      showSprint={false}
      onOpen={() => undefined}
      onMoveBy={() => undefined}
      onReorder={() => undefined}
    />,
  )
  return screen.getByRole('button', { name: /PFI-001/ })
}

describe('labels on a card (PR-14)', () => {
  it('keeps the labels together in a row of their own, apart from the assignee and dates', () => {
    const button = card([
      { id: 'l1', name: 'urgent', color: '#e5484d' },
      { id: 'l2', name: 'bug', color: null },
    ])
    const row = button.querySelector('.ticket-card-labels')
    expect(row).not.toBeNull()
    expect([...row!.querySelectorAll('.label-chip')].map((chip) => chip.textContent)).toEqual(['bug', 'urgent'])
    expect(button.querySelector('.ticket-card-foot .label-chip')).toBeNull()
  })

  it('shows a stored colour as a dot beside the name, never instead of it, and ignores a colour that is not one', () => {
    const button = card([
      { id: 'l1', name: 'urgent', color: '#e5484d' },
      { id: 'l2', name: 'bug', color: 'red; background: url(x)' },
    ])
    const [bug, urgent] = [...button.querySelectorAll('.ticket-card-labels .label-chip')]
    const dot = urgent.querySelector<HTMLElement>('.label-dot')
    expect(dot?.getAttribute('aria-hidden')).toBe('true')
    expect(dot?.style.backgroundColor).toBe('rgb(229, 72, 77)')
    expect(urgent.textContent).toBe('urgent')
    expect(bug.querySelector('.label-dot')).toBeNull()
  })

  it('orders the chips by group, then name, and names the group for assistive technology (PFI-169)', async () => {
    api.listLabelGroups.mockResolvedValue([
      { id: 'g2', projectId: 'p', name: 'Area', selection: 'MULTIPLE', position: 1, version: 1 },
      { id: 'g1', projectId: 'p', name: 'Customer', selection: 'SINGLE', position: 0, version: 1 },
    ])
    const button = card([
      { id: 'l1', name: 'API', color: null, groupId: 'g2' },
      { id: 'l2', name: 'Acme', color: null, groupId: 'g1' },
      { id: 'l3', name: 'urgent', color: null },
    ])
    await waitFor(() => expect([...button.querySelectorAll('.ticket-card-labels .label-chip')].map((chip) => chip.textContent)).toEqual(['Customer: Acme', 'Area: API', '+1']))
  })
})
