import { cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Ticket } from '@penfii/contracts'

vi.mock('../../api', () => ({ api: {} }))

import { TicketProperties } from './TicketProperties'
import type { ProjectContext } from './projectContext'
import { renderWithProviders } from '../../test/renderWithProviders'

const ctx = { board: { states: [], canEdit: true, canManageWorkflow: false }, members: [], labels: [], types: [], sprints: [], milestones: [] } as unknown as ProjectContext
const ticket = { id: 't', workspaceId: 'w', projectId: 'p', statusId: 's', labels: [], priority: 'NONE', assigneeId: null, dueOn: null } as unknown as Ticket

function view(canEdit: boolean) {
  renderWithProviders(<TicketProperties ticket={ticket} ctx={ctx} canEdit={canEdit} busy={false} onSave={() => undefined} onStatus={() => undefined} />)
}

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

describe('an archived Project (PFI-178)', () => {
  it('shows the priority, assignee, requester and type as the values they hold, with no picker or arrow', () => {
    const held = { ...ticket, priority: 'HIGH', assigneeId: 'u1', assigneeName: 'Mina', requesterId: 'u1', requesterName: 'Mina', ticketType: { id: 'ty', name: 'Bug' } } as unknown as Ticket
    const members = [{ userId: 'u1', displayName: 'Mina' }]
    const withTypes = { ...ctx, members, types: [{ id: 'ty', name: 'Bug' }] } as unknown as ProjectContext
    const { container } = renderWithProviders(<TicketProperties ticket={held} ctx={withTypes} canEdit={false} frozen busy={false} onSave={() => undefined} onStatus={() => undefined} />)
    const rows = Array.from(container.querySelectorAll('.prop-frozen')).map((node) => node.textContent)
    expect(rows).toEqual(expect.arrayContaining(['High', 'Mina', 'Bug']))
    for (const name of ['Priority', 'Assignee', 'Requester', 'Type']) expect(screen.queryByRole('combobox', { name })).toBeNull()
  })

  it('keeps the pickers for a Project that is not archived', () => {
    view(true)
    expect(screen.getByRole('combobox', { name: 'Priority' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Assignee' })).toBeTruthy()
  })
})

describe('Label creation is Collaborate', () => {
  it('is offered to an editor who is not the Project admin', () => {
    view(true)
    expect(screen.getByLabelText('New label name')).toBeTruthy()
  })

  it('is not offered to a reader', () => {
    view(false)
    expect(screen.queryByLabelText('New label name')).toBeNull()
  })
})

// Found by looking at the pass's screenshots: the folded properties' summary printed an estimate as "[object Object]".
describe('the summary of the folded properties', () => {
  it('says an estimate as the number and its unit', () => {
    const estimated = { ...ticket, hierarchyKind: 'TASK', estimate: { value: '5', unit: 'POINTS' } } as unknown as Ticket
    renderWithProviders(<TicketProperties ticket={estimated} ctx={{ ...ctx, board: { ...ctx.board, estimateUnit: 'POINTS' } } as unknown as ProjectContext} canEdit busy={false} onSave={() => undefined} onStatus={() => undefined} />)
    const toggle = screen.getByRole('button', { name: /More properties|All properties|properties/i })
    expect(toggle.parentElement?.textContent ?? '').not.toContain('[object Object]')
    expect(toggle.parentElement?.textContent ?? '').toContain('Estimate 5 pt')
  })
})
