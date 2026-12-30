import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { TicketLabel } from '@penfii/contracts'

const api = vi.hoisted(() => ({ listLabelGroups: vi.fn(), createProjectLabel: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { LabelField } from './fields'

const labels: TicketLabel[] = [
  { id: 'a', name: 'Acme', color: null, groupId: 'g1' },
  { id: 'b', name: 'Beta', color: null, groupId: 'g1' },
  { id: 'c', name: 'API', color: null, groupId: 'g2' },
  { id: 'd', name: 'urgent', color: null },
]
const groups = [
  { id: 'g1', projectId: 'p', name: 'Customer', selection: 'SINGLE', position: 0, version: 1 },
  { id: 'g2', projectId: 'p', name: 'Area', selection: 'MULTIPLE', position: 1, version: 1 },
]

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.listLabelGroups.mockReset()
  api.listLabelGroups.mockResolvedValue(groups)
})
afterEach(cleanup)

function mount(selected: string[], onChange = vi.fn()) {
  renderWithProviders(<LabelField projectId="p" labels={labels} selected={selected} onChange={onChange} disabled={false} canCreate={false} />, { route: '/w/w/projects/p/work', path: '/w/:workspaceId/projects/:projectId/work' })
  return onChange
}

describe('the label picker with groups (PFI-169)', () => {
  it('lists labels by group in group order with "No group" last, and a link to manage them', async () => {
    mount([])
    expect(await screen.findByRole('radiogroup', { name: 'Customer' })).toBeTruthy()
    const headings = [...document.querySelectorAll('legend')].map((legend) => legend.textContent)
    expect(headings[0]).toContain('Customer')
    expect(headings[1]).toBe('Area')
    expect(headings[2]).toBe('No group')
    expect(screen.getByRole('link', { name: 'Manage labels' }).getAttribute('href')).toBe('/w/w/projects/p/settings')
  })

  it('replaces the label of a choose-one group and lets it be cleared with "None"', async () => {
    const onChange = mount(['a', 'd'])
    fireEvent.click(await screen.findByRole('radio', { name: 'Beta' }))
    expect(onChange).toHaveBeenLastCalledWith(['d', 'b'])
    fireEvent.click(screen.getByRole('radio', { name: 'None' }))
    expect(onChange).toHaveBeenLastCalledWith(['d'])
  })

  it('keeps a group that allows several as toggles', async () => {
    const onChange = mount(['c'])
    fireEvent.click(await screen.findByRole('radiogroup', { name: 'Customer' }).then(() => screen.getByRole('button', { name: 'API' })))
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  it('asks to keep only one when a restored selection holds two of a choose-one group', async () => {
    mount(['a', 'b'])
    expect(await screen.findByText('Customer: keep only one')).toBeTruthy()
  })
})

describe('a new label from a Ticket field', () => {
  it.each([
    ['no answer came', new TypeError('Failed to fetch'), /we do not know whether it was made/],
    ['the server refuses', new ApiError(403, 'forbidden', 'no'), /Could not save/],
  ])('says what is known when %s, and keeps the name', async (_why, cause, text) => {
    api.createProjectLabel.mockRejectedValue(cause)
    renderWithProviders(<LabelField projectId="p" labels={labels} selected={[]} onChange={vi.fn()} disabled={false} canCreate />, { route: '/w/w/projects/p/work', path: '/w/:workspaceId/projects/:projectId/work' })
    const box = await screen.findByRole<HTMLInputElement>('textbox', { name: 'New label name' })
    fireEvent.change(box, { target: { value: 'New one' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add label' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    expect(box.value).toBe('New one')
    // What is typed next is another wish: the line goes.
    fireEvent.change(box, { target: { value: 'New two' } })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
