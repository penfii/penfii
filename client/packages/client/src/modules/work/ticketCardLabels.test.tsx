import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureStates, fixtureTicket as ticket } from './testFixtures'
import { TicketCard } from './TicketCard'
import { renderWithProviders } from '../../test/renderWithProviders'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ getFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  api.getFavorites.mockResolvedValue([])
})

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

function card(labels: Array<{ id: string; name: string; color: string | null }>) {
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
    expect([...row!.querySelectorAll('.label-chip')].map((chip) => chip.textContent)).toEqual(['urgent', 'bug'])
    expect(button.querySelector('.ticket-card-foot .label-chip')).toBeNull()
  })

  it('shows a stored colour as a dot beside the name, never instead of it, and ignores a colour that is not one', () => {
    const button = card([
      { id: 'l1', name: 'urgent', color: '#e5484d' },
      { id: 'l2', name: 'bug', color: 'red; background: url(x)' },
    ])
    const [urgent, bug] = [...button.querySelectorAll('.ticket-card-labels .label-chip')]
    const dot = urgent.querySelector<HTMLElement>('.label-dot')
    expect(dot?.getAttribute('aria-hidden')).toBe('true')
    expect(dot?.style.backgroundColor).toBe('rgb(229, 72, 77)')
    expect(urgent.textContent).toBe('urgent')
    expect(bug.querySelector('.label-dot')).toBeNull()
  })
})
