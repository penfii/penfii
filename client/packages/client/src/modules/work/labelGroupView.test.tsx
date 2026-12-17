import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LabelGroup, TicketLabel, ViewDefinition } from '@penfii/contracts'

import { renderWithProviders } from '../../test/renderWithProviders'
import { toggleLabel, toggleNoValue } from './labelFilter'
import { FilterPanel } from './FilterPanel'
import { ViewBar } from './ViewBar'
import { defaultDefinition, emptyFilter } from './viewModel'

// What the screen asks the server and the test does not care about is answered here: a test never reaches the network.
const api = vi.hoisted(() => ({ getFavorites: vi.fn() }))
vi.mock('../../api', () => ({ api }))
beforeEach(() => {
  api.getFavorites.mockResolvedValue([])
  localStorage.setItem('penfii.locale', 'en-US')
})
afterEach(cleanup)

const customer: LabelGroup = { id: 'g-customer', projectId: 'p', name: 'Customer', selection: 'SINGLE', position: 0, version: 1 }
const area: LabelGroup = { id: 'g-area', projectId: 'p', name: 'Area', selection: 'MULTIPLE', position: 1, version: 1 }
const acme: TicketLabel = { id: 'l-acme', name: 'Acme', color: null, groupId: 'g-customer' }
const beta: TicketLabel = { id: 'l-beta', name: 'Beta', color: null, groupId: 'g-customer' }
const north: TicketLabel = { id: 'l-north', name: 'North', color: null, groupId: 'g-area' }
const plain: TicketLabel = { id: 'l-plain', name: 'urgent-fix', color: null, groupId: null }
const labels = [acme, beta, north, plain]

describe('the label filter by group', () => {
  it('puts a label of a group into that group\'s set, one of no group into the flat list, and takes them out again', () => {
    let filter = toggleLabel(emptyFilter(), acme, labels)
    filter = toggleLabel(filter, beta, labels)
    filter = toggleLabel(filter, north, labels)
    filter = toggleLabel(filter, plain, labels)
    expect(filter.labelIds).toEqual(['l-plain'])
    expect(filter.labelSets).toEqual([{ labelIds: ['l-acme', 'l-beta'] }, { labelIds: ['l-north'] }])
    filter = toggleLabel(filter, north, labels)
    filter = toggleLabel(filter, plain, labels)
    expect(filter.labelIds).toEqual([])
    expect(filter.labelSets).toEqual([{ labelIds: ['l-acme', 'l-beta'] }])
  })

  it('keeps "no value" with the group\'s set and drops a set that has nothing left', () => {
    let filter = toggleNoValue(emptyFilter(), 'g-customer', labels)
    expect(filter.labelSets).toEqual([{ labelIds: [], includeNone: 'g-customer' }])
    filter = toggleLabel(filter, acme, labels)
    expect(filter.labelSets).toEqual([{ labelIds: ['l-acme'], includeNone: 'g-customer' }])
    filter = toggleNoValue(filter, 'g-customer', labels)
    expect(filter.labelSets).toEqual([{ labelIds: ['l-acme'] }])
    filter = toggleLabel(filter, acme, labels)
    expect(filter.labelSets).toEqual([])
  })

  it('shows a plain list while the Project has no group and a section for each group once it has', () => {
    renderWithProviders(<FilterPanel filter={emptyFilter()} labels={[plain]} members={[]} types={[]} planning={undefined} onChange={vi.fn()} />)
    expect(screen.queryByText('No value')).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'urgent-fix' })).toBeTruthy()
    cleanup()
    renderWithProviders(<FilterPanel filter={emptyFilter()} labels={labels} labelGroups={[area, customer]} members={[]} types={[]} planning={undefined} onChange={vi.fn()} />)
    const sections = screen.getAllByRole('group').filter((node) => node.hasAttribute('data-label-group'))
    // In the order of the groups (Customer comes before Area by position), the labels of no group last.
    expect(sections.map((node) => node.getAttribute('data-label-group'))).toEqual(['g-customer', 'g-area', 'none'])
    expect(within(sections[0] as HTMLElement).getAllByRole('checkbox').map((box) => box.parentElement?.textContent)).toEqual(['Acme', 'Beta', 'No value'])
    expect(within(sections[2] as HTMLElement).queryByText('No value')).toBeNull()
  })

  it('writes what is ticked into the filter: a label into its group\'s set and "no value" for the group', () => {
    const onChange = vi.fn()
    renderWithProviders(<FilterPanel filter={emptyFilter()} labels={labels} labelGroups={[customer, area]} members={[]} types={[]} planning={undefined} onChange={onChange} />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Acme' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ labelSets: [{ labelIds: ['l-acme'] }] }))
    const customerSection = document.querySelector('[data-label-group="g-customer"]') as HTMLElement
    fireEvent.click(within(customerSection).getByRole('checkbox', { name: 'No value' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ labelSets: [{ labelIds: [], includeNone: 'g-customer' }] }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'urgent-fix' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ labelIds: ['l-plain'] }))
  })

  it('shows a label an older View chose in the flat list as ticked, in its group', () => {
    renderWithProviders(<FilterPanel filter={{ ...emptyFilter(), labelIds: ['l-north'] }} labels={labels} labelGroups={[customer, area]} members={[]} types={[]} planning={undefined} onChange={vi.fn()} />)
    expect((screen.getByRole('checkbox', { name: 'North' }) as HTMLInputElement).checked).toBe(true)
  })
})

describe('the grouping control and the header note', () => {
  function bar(options: { layout?: 'BOARD' | 'TABLE'; definition?: ViewDefinition; groupGone?: boolean; onChange?: (definition: ViewDefinition) => void; onDismiss?: () => void }) {
    return (
      <ViewBar
        workspaceId="w1" target="PROJECT" layout={options.layout ?? 'TABLE'} isAdmin={false} views={[]} activeId={null} definition={options.definition ?? defaultDefinition()} dirty={false}
        labels={labels} labelGroups={[customer, area]} groupGone={options.groupGone} onDismissGroupGone={options.onDismiss} members={[]} types={[]} planning={undefined} density="basic" ownDisplay={false}
        onResetDisplay={vi.fn()} onLayout={vi.fn()} onSelect={vi.fn()} onChange={options.onChange ?? vi.fn()} onReset={vi.fn()}
        onSave={vi.fn()} onSaveAs={vi.fn()} onRename={vi.fn()} onDelete={vi.fn()}
      />
    )
  }

  it('offers every group to a Table and sends the group with the choice', () => {
    const onChange = vi.fn()
    renderWithProviders(bar({ onChange }))
    const select = screen.getByRole('combobox', { name: 'Group' })
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(expect.arrayContaining(['Label group: Customer', 'Label group: Area']))
    fireEvent.change(select, { target: { value: 'LABEL_GROUP:g-area' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ group: 'LABEL_GROUP', labelGroupId: 'g-area' }))
    fireEvent.change(select, { target: { value: 'PRIORITY' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ group: 'PRIORITY', labelGroupId: null }))
  })

  it('offers a Board only the group that takes one label', () => {
    renderWithProviders(bar({ layout: 'BOARD' }))
    const options = within(screen.getByRole('combobox', { name: 'Group' })).getAllByRole('option').map((option) => option.textContent)
    expect(options).toContain('Label group: Customer')
    expect(options).not.toContain('Label group: Area')
  })

  it('selects the open group and tells once that a deleted group went back to the default grouping', () => {
    const onDismiss = vi.fn()
    const definition: ViewDefinition = { ...defaultDefinition(), group: 'LABEL_GROUP', labelGroupId: 'g-customer' }
    renderWithProviders(bar({ definition }))
    expect((screen.getByRole('combobox', { name: 'Group' }) as HTMLSelectElement).value).toBe('LABEL_GROUP:g-customer')
    expect(screen.queryByText(/was deleted/)).toBeNull()
    cleanup()
    renderWithProviders(bar({ groupGone: true, onDismiss }))
    expect(screen.getByRole('status')).toHaveProperty('textContent', expect.stringContaining('The label group this View grouped by was deleted'))
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(onDismiss).toHaveBeenCalledOnce()
  })
})
