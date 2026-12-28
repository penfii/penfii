import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type WorkflowDefinition } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(), getProjectBoard: vi.fn(), updateWorkflowState: vi.fn(), createWorkflowState: vi.fn(), deleteWorkflowState: vi.fn(), listAutomationRules: vi.fn(), getAutomationRule: vi.fn(),
  getProjectWorkflow: vi.fn(), saveWorkflowDraft: vi.fn(), deleteWorkflowDraft: vi.fn(), validateWorkflow: vi.fn(), applyWorkflow: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectLabels: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { renderWithProviders } from '../../test/renderWithProviders'
import { WorkflowEditor } from './WorkflowEditor'

const state = (id: string, name: string, position: number, category: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE') => ({ id, projectId: 'p', name, category, position, isInitial: position === 1, wipLimit: null })
const definition = (over: Partial<WorkflowDefinition> = {}): WorkflowDefinition => ({
  projectId: 'p', version: 3, mode: 'FLEXIBLE', canManage: true, draft: null,
  states: [state('todo', 'Todo', 1, 'NOT_STARTED'), state('doing', 'Doing', 2, 'IN_PROGRESS'), state('done', 'Done', 3, 'DONE')],
  transitions: [{ id: 't1', name: 'Start', fromStatusId: 'todo', toStatusId: 'doing', typeIds: null, hierarchyKinds: null, rules: [] }],
  ...over,
})
const report = (over: Record<string, unknown> = {}) => ({ version: 3, valid: true, errors: [], warnings: [], impact: { added: 1, removed: 0, changed: 0, states: [{ id: 'todo', name: 'Todo', tickets: 4, pathsOutBefore: 1, pathsOutAfter: 2 }] }, ...over })

function mount() {
  return renderWithProviders(<WorkflowEditor workspaceId="w" projectId="p" />, { route: '/w/w/projects/p/workflow', path: '/w/:workspaceId/projects/:projectId/workflow' })
}
/** The editor opens on States; most of these tests are about the draft, which lives on Transitions and Mode and rules. */
async function mountTransitions() {
  const view = mount()
  fireEvent.click(await screen.findByRole('tab', { name: 'Transitions' }))
  return view
}
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [{ id: 'p', name: 'Alpha', canManage: true }] })
  api.getProjectWorkflow.mockResolvedValue(definition())
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'Mina' }])
  api.getProjectTicketTypes.mockResolvedValue([{ id: 'ty1', name: 'FEATURE' }, { id: 'ty2', name: 'BUG' }])
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectBoard.mockResolvedValue({ canManageWorkflow: true, workflowVersion: 3, states: [], columns: [{ stateIds: ['todo'], ticketCount: 0 }, { stateIds: ['doing'], ticketCount: 4 }, { stateIds: ['done'], ticketCount: 0 }] })
  api.saveWorkflowDraft.mockResolvedValue({ baseVersion: 3, updatedAt: 'now' })
  api.deleteWorkflowDraft.mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('the Workflow editor', () => {
  it('lists the transitions and edits one into the draft, which can be saved against the version it started from', async () => {
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Start' }))
    fireEvent.click(screen.getByLabelText('The assignee'))
    expect(button('Validate and apply').disabled).toBe(false)
    fireEvent.click(button('Save draft'))
    await waitFor(() => expect(api.saveWorkflowDraft).toHaveBeenCalled())
    expect(api.saveWorkflowDraft.mock.calls[0]![0]).toBe('p')
    expect(api.saveWorkflowDraft.mock.calls[0]![1]).toBe(3)
    expect(api.saveWorkflowDraft.mock.calls[0]![2].transitions[0]).toMatchObject({ id: 't1', rules: [{ kind: 'ASSIGNEE' }] })
    expect(await screen.findByText('Draft saved.')).toBeTruthy()
  })

  it('applies only after the warnings are acknowledged, sending the edited version and the codes', async () => {
    api.validateWorkflow.mockResolvedValue(report({ warnings: [{ code: 'restriction_added', message: 'x', details: { states: [{ id: 'todo', name: 'Todo', tickets: 4 }] } }] }))
    api.applyWorkflow.mockResolvedValue(definition({ version: 4 }))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Add transition' }))
    fireEvent.click(button('Validate and apply'))
    const dialog = await screen.findByRole('dialog')
    // One sentence: the message's own full stop is not followed by the names' colon.
    expect(await within(dialog).findByText('These states can now only move along their transitions: Todo')).toBeTruthy()
    const apply = within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    expect(apply.disabled).toBe(true)
    fireEvent.click(within(dialog).getByLabelText('I have read this'))
    expect(apply.disabled).toBe(false)
    fireEvent.click(apply)
    await waitFor(() => expect(api.applyWorkflow).toHaveBeenCalledTimes(1))
    const call = api.applyWorkflow.mock.calls[0]!
    expect(call[1]).toBe(3)
    expect(call[3]).toEqual(['restriction_added'])
    expect(call[2].transitions).toHaveLength(2)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('does not let an invalid definition be applied and names the transition at fault', async () => {
    api.validateWorkflow.mockResolvedValue(report({ valid: false, errors: [{ code: 'duplicate_name', message: 'dup', transitionIndex: 0, ruleIndex: null }] }))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Add transition' }))
    fireEvent.click(button('Validate and apply'))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/Start: The name is used twice\./)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows the latest definition on a version conflict and keeps the edits on top of it when asked', async () => {
    // The order that decided this test when the machine was busy: the dialog's text is in the page (and found) before its
    // effect has called showModal(), and a closed dialog is not in the accessibility tree. Here it is always so.
    const showModal = HTMLDialogElement.prototype.showModal
    vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(function (this: HTMLDialogElement) { setTimeout(() => showModal.call(this), 20) })
    api.validateWorkflow.mockResolvedValue(report())
    const latest = definition({ version: 5, transitions: [{ id: 't1', name: 'Start', fromStatusId: 'todo', toStatusId: 'doing', typeIds: null, hierarchyKinds: null, rules: [] }, { id: 't9', name: 'Ship', fromStatusId: 'doing', toStatusId: 'done', typeIds: null, hierarchyKinds: null, rules: [] }] })
    api.applyWorkflow.mockRejectedValueOnce(new ApiError(409, 'workflow_version_conflict', 'conflict', { currentVersion: 5, current: latest })).mockResolvedValueOnce(definition({ version: 6 }))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Add transition' }))
    fireEvent.click(button('Validate and apply'))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }))
    // The button, not the title: the text is in the page before the dialog is open, and only an open dialog has buttons.
    const keep = await screen.findByRole('button', { name: 'Keep my changes and continue' })
    expect(screen.getByText('Someone changed the workflow first')).toBeTruthy()
    expect(screen.getByText(/Latest transitions: Start, Ship/)).toBeTruthy()
    fireEvent.click(keep)
    await waitFor(() => expect(screen.queryByText('Someone changed the workflow first')).toBeNull())
    fireEvent.click(button('Validate and apply'))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }))
    await waitFor(() => expect(api.applyWorkflow).toHaveBeenCalledTimes(2))
    expect(api.applyWorkflow.mock.calls[1]![1]).toBe(5)
  })

  it('loads the latest and drops the edits and the stale draft only when asked once more (M63)', async () => {
    api.validateWorkflow.mockResolvedValue(report())
    const latest = definition({ version: 5, transitions: [] })
    api.applyWorkflow.mockRejectedValueOnce(new ApiError(409, 'workflow_version_conflict', 'conflict', { currentVersion: 5, current: latest }))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Add transition' }))
    fireEvent.click(button('Validate and apply'))
    fireEvent.click(await screen.findByRole('button', { name: 'Apply' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard my changes and load the latest…' }))
    expect(screen.getByText(/are all removed and replaced by the latest workflow/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(api.deleteWorkflowDraft).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard my changes and load the latest…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard my changes' }))
    await waitFor(() => expect(api.deleteWorkflowDraft).toHaveBeenCalled())
    expect(await screen.findByText(/No transitions yet/)).toBeTruthy()
  })

  it('starts from the saved draft and says so', async () => {
    const stored = definition()
    api.getProjectWorkflow.mockResolvedValue({ ...stored, draft: { baseVersion: 3, updatedAt: 'x', body: { mode: 'CONTROLLED', transitions: [] } } })
    await mountTransitions()
    expect(await screen.findByText('Your saved draft was loaded.')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: 'Mode and rules' }))
    expect((screen.getByLabelText(/Controlled/) as HTMLInputElement).checked).toBe(true)
  })

  it('is read-only for someone who cannot manage the workflow', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ canManage: false }))
    await mountTransitions()
    expect(await screen.findByText('Start')).toBeTruthy()
    expect(screen.getByText(/Project admins edit transitions/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add transition' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Validate and apply' })).toBeNull()
  })

  it('draws each transition as an arrow with its name and titles a read-only view as such', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ canManage: false }))
    const { container } = await mountTransitions()
    expect(await screen.findByRole('heading', { name: 'View workflow' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Edit workflow' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }))
    const line = container.querySelector('line[marker-end]')
    expect(line?.getAttribute('marker-end')).toBe('url(#wfe-arrow)')
    expect(container.querySelector('.wfe-edge-label')?.textContent).toBe('Start')
    // The arrow ends at the edge of the box, not at its centre where the box would hide it.
    // 'Doing' is the second box: x 252..402, centre 327. The arrow stops at its left edge.
    expect(Number(line?.getAttribute('x2'))).toBeLessThan(327 - 70)
  })

  it('PFI-146: draws the graph twice as large at a root font size of 200 % and never shrinks it below that', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ canManage: false }))
    document.documentElement.style.fontSize = '32px'
    try {
      const { container } = await mountTransitions()
      expect(await screen.findByRole('heading', { name: 'View workflow' })).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Graph' }))
      const svg = container.querySelector<SVGElement>('svg.wfe-graph')!
      const [, , width] = svg.getAttribute('viewBox')!.split(' ').map(Number)
      // Boxes are 300 wide (150 at the default size), the drawing keeps its size in pixels, and the box around it scrolls.
      expect(container.querySelector('rect.wfe-node')?.getAttribute('width')).toBe('300')
      expect(svg.style.minWidth).toBe(`max(40rem, ${String(width)}px)`)
      expect(svg.parentElement?.classList.contains('wfe-graph-wrap')).toBe(true)
    } finally {
      document.documentElement.style.fontSize = ''
    }
  })

  it('does not let All be unchecked before the ticket types are known, which would select none', async () => {
    api.getProjectTicketTypes.mockReturnValue(new Promise(() => undefined))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Start' }))
    const all = within(screen.getByRole('group', { name: 'Ticket types' })).getByLabelText<HTMLInputElement>('All')
    await waitFor(() => expect(api.getProjectTicketTypes).toHaveBeenCalled())
    expect(all.checked).toBe(true)
    expect(all.disabled).toBe(true)
  })

  it('limits a transition to chosen ticket types and writes field conditions the server accepts', async () => {
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Start' }))
    const typeGroup = screen.getByRole('group', { name: 'Ticket types' })
    const all = within(typeGroup).getByLabelText<HTMLInputElement>('All')
    // Unchecking All selects every type, so it is offered once the types have loaded.
    await waitFor(() => expect(all.disabled).toBe(false))
    fireEvent.click(all)
    // Every type is selected now; taking FEATURE out leaves BUG.
    const feature = await within(typeGroup).findByLabelText<HTMLInputElement>('FEATURE')
    expect(feature.checked).toBe(true)
    fireEvent.click(feature)
    fireEvent.click(screen.getByRole('button', { name: 'Add a field condition' }))
    fireEvent.change(screen.getByLabelText('Add a field condition', { selector: 'select' }), { target: { value: 'dueOn' } })
    fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'GTE' } })
    fireEvent.change(screen.getByLabelText('Due date', { selector: 'input[type=date]' }), { target: { value: '2026-12-31' } })
    fireEvent.click(button('Save draft'))
    await waitFor(() => expect(api.saveWorkflowDraft).toHaveBeenCalled())
    expect(api.saveWorkflowDraft.mock.calls[0]![2].transitions[0]).toMatchObject({ typeIds: ['ty2'], rules: [{ kind: 'FIELD', field: 'dueOn', op: 'GTE', value: '2026-12-31' }] })
  })

  it('writes a priority "is one of" condition as a list', async () => {
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit: Start' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add a field condition' }))
    fireEvent.change(screen.getByLabelText('Add a field condition', { selector: 'select' }), { target: { value: 'priority' } })
    fireEvent.change(screen.getByLabelText('Operator'), { target: { value: 'IN' } })
    const values = screen.getByRole('group', { name: 'Values (one or more)' })
    fireEvent.click(within(values).getByLabelText('Urgent'))
    fireEvent.click(button('Save draft'))
    await waitFor(() => expect(api.saveWorkflowDraft).toHaveBeenCalled())
    expect(api.saveWorkflowDraft.mock.calls[0]![2].transitions[0].rules).toEqual([{ kind: 'FIELD', field: 'priority', op: 'IN', value: ['HIGH', 'URGENT'] }])
  })
})

describe('strict mode without a way out (PR-16, M43)', () => {
  it('names every State a ticket can reach or holds with no way out, final ones apart, and applies only after both are answered', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ mode: 'FLEXIBLE' }))
    api.validateWorkflow.mockResolvedValue(report({
      warnings: [{ code: 'mode_tightened', message: 'x', details: {} }, { code: 'states_without_exit', message: 'x', details: { states: [{ id: 'done', name: 'Done', tickets: 2 }] } }],
      impact: { added: 0, removed: 0, changed: 0, states: [{ id: 'todo', name: 'Todo', tickets: 0, pathsOutBefore: 1, pathsOutAfter: 1 }, { id: 'doing', name: 'Doing', tickets: 0, pathsOutBefore: 0, pathsOutAfter: 0 }, { id: 'done', name: 'Done', tickets: 2, pathsOutBefore: 0, pathsOutAfter: 0 }] },
    }))
    api.applyWorkflow.mockResolvedValue(definition({ version: 4, mode: 'CONTROLLED' }))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('tab', { name: 'Mode and rules' }))
    fireEvent.click(screen.getByRole('radio', { name: /^Controlled/ }))
    fireEvent.click(button('Validate and apply'))
    const dialog = await screen.findByRole('dialog')
    const ends = await within(dialog).findByRole('region', { name: 'States with no way out' })
    // Todo has a transition (Start) to Doing, so a ticket reaches Doing, which has no way out (X2-10). Done holds tickets
    // and has none either: a final State may be an end on purpose, so it is named apart and not called a fault.
    expect(within(ends).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Doing — tickets can reach it'])
    const finals = within(dialog).getByRole('region', { name: 'Final states with no way out' })
    expect(within(finals).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Done — 2 tickets'])
    expect(finals.textContent).toContain('can be ends on purpose')
    const apply = within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement
    fireEvent.click(within(dialog).getByLabelText('I have read this'))
    expect(apply.disabled).toBe(true)
    fireEvent.click(within(ends).getByLabelText('I understand these states have no way out'))
    // The server's warning names Done (it holds tickets): keeping it as an end is the person's answer to it.
    expect(apply.disabled).toBe(true)
    fireEvent.click(within(finals).getByLabelText('Keep them as ends'))
    expect(apply.disabled).toBe(false)
    fireEvent.click(apply)
    await waitFor(() => expect(api.applyWorkflow).toHaveBeenCalledTimes(1))
    expect(api.applyWorkflow.mock.calls[0]![3]).toEqual(['mode_tightened', 'states_without_exit'])
  })

  it('adds a way out of each named State on request and checks the draft again', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ mode: 'CONTROLLED', transitions: [] }))
    const impact = (tickets: number) => ({ added: 0, removed: 0, changed: 0, states: [{ id: 'todo', name: 'Todo', tickets: 0, pathsOutBefore: 0, pathsOutAfter: 0 }, { id: 'doing', name: 'Doing', tickets, pathsOutBefore: 0, pathsOutAfter: 0 }, { id: 'done', name: 'Done', tickets: 0, pathsOutBefore: 0, pathsOutAfter: 0 }] })
    api.validateWorkflow.mockResolvedValueOnce(report({ impact: impact(3) })).mockResolvedValueOnce(report({ impact: impact(3) })).mockResolvedValueOnce(report({ impact: impact(3) }))
    await mountTransitions()
    fireEvent.click(await screen.findByRole('button', { name: 'Add transition' }))
    fireEvent.click(button('Validate and apply'))
    const dialog = await screen.findByRole('dialog')
    const ends = await within(dialog).findByRole('region', { name: 'States with no way out' })
    // The new transition goes Todo → Doing, so Todo has a way out; Doing holds tickets and has none.
    expect(within(ends).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Doing — 3 tickets'])
    fireEvent.click(within(ends).getByRole('button', { name: 'Add the missing transitions' }))
    await waitFor(() => expect(api.validateWorkflow).toHaveBeenCalledTimes(2))
    expect(api.validateWorkflow.mock.calls[1]![1].transitions.map((x: { name: string }) => x.name)).toEqual(['Todo → Doing', 'Doing → Done'])
    await waitFor(() => expect(within(screen.getByRole('dialog')).queryByRole('region', { name: 'States with no way out' })).toBeNull())
    // Done is now reached and has no way out: said, with a way back offered, but not in the way of applying (no tickets there).
    const finals = within(screen.getByRole('dialog')).getByRole('region', { name: 'Final states with no way out' })
    expect(within(finals).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Done — tickets can reach it'])
    expect((within(screen.getByRole('dialog')).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(within(finals).getByRole('button', { name: 'Add a way back' }))
    await waitFor(() => expect(api.validateWorkflow).toHaveBeenCalledTimes(3))
    expect(api.validateWorkflow.mock.calls[2]![1].transitions.map((x: { name: string }) => x.name)).toEqual(['Todo → Doing', 'Doing → Done', 'Done → Todo'])
  })
})

describe('the States tab (PFI-126)', () => {
  it('opens on States, says that state changes are immediate, and names the draft scope', async () => {
    mount()
    expect(await screen.findByRole('tab', { name: 'States', selected: true })).toBeTruthy()
    expect(screen.getByText(/State changes take effect as soon as you save them/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Select state / }).map((item) => item.textContent)).toEqual([
      expect.stringContaining('Todo'), expect.stringContaining('Doing'), expect.stringContaining('Done'),
    ])
    // The draft's buttons belong to transitions, the mode and rules.
    expect(screen.queryByRole('button', { name: 'Validate and apply' })).toBeNull()
  })

  it('renames a state with one command checked against the workflow version, and carries the draft over to the new version', async () => {
    api.updateWorkflowState.mockResolvedValue({ version: 4 })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    const name = screen.getByRole('textbox', { name: 'Name of Todo' }) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Backlog' } })
    api.getProjectWorkflow.mockResolvedValue(definition({ version: 4 }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateWorkflowState).toHaveBeenCalledWith('p', 'todo', { expectedWorkflowVersion: 3, name: 'Backlog' }))
    // The draft that is saved next is based on the version the state change produced.
    fireEvent.click(screen.getByRole('tab', { name: 'Transitions' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add transition' }))
    fireEvent.click(button('Save draft'))
    await waitFor(() => expect(api.saveWorkflowDraft).toHaveBeenCalled())
    expect(api.saveWorkflowDraft.mock.calls[0]![1]).toBe(4)
  })

  it('refuses at the field a name another state has, trimmed and whatever its case, for a new state and a rename (PFI-258)', async () => {
    mount()
    const added = await screen.findByRole('textbox', { name: 'State name' })
    fireEvent.change(added, { target: { value: '  dOING ' } })
    expect(screen.getByRole('alert').textContent).toBe('A state with this name already exists.')
    expect(added.getAttribute('aria-invalid')).toBe('true')
    expect((screen.getByRole('button', { name: 'Add' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(added.closest('form')!)
    expect(api.createWorkflowState).not.toHaveBeenCalled()
    fireEvent.change(added, { target: { value: '' } })

    fireEvent.click(screen.getByRole('button', { name: 'Select state Todo' }))
    const rename = screen.getByRole('textbox', { name: 'Name of Todo' })
    fireEvent.change(rename, { target: { value: 'done ' } })
    expect(screen.getByRole('alert').textContent).toBe('A state with this name already exists.')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    // Its own name written another way is not another state's.
    fireEvent.change(rename, { target: { value: 'TODO' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    expect(api.updateWorkflowState).not.toHaveBeenCalled()
  })

  it('says the same sentence when the server refuses the name, because another admin took it first (PFI-284)', async () => {
    api.updateWorkflowState.mockRejectedValue(new ApiError(409, 'state_name_taken', 'taken'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of Todo' }), { target: { value: 'Backlog' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toContain('A state with this name already exists.')
    expect((screen.getByRole('textbox', { name: 'Name of Todo' }) as HTMLInputElement).value).toBe('Backlog')
  })

  it('keeps what was typed and says so when another admin changed the workflow first', async () => {
    api.updateWorkflowState.mockRejectedValue(new ApiError(409, 'workflow_version_conflict', 'stale'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of Todo' }), { target: { value: 'Backlog' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect((screen.getByRole('textbox', { name: 'Name of Todo' }) as HTMLInputElement).value).toBe('Backlog')
  })

  it('disables the meaning of a state that has tickets and says why, and blocks its deletion with the count', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Doing' }))
    expect((screen.getByRole('combobox', { name: 'Meaning of Doing' }) as HTMLSelectElement).disabled).toBe(true)
    expect(screen.getByText('It has 4 ticket(s), so its meaning cannot change.')).toBeTruthy()
    expect(screen.getByText(/4 ticket\(s\) remain, including archived and trashed ones/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Delete Doing' }) as HTMLButtonElement).disabled).toBe(true)
    // The search takes a state itself (the Board and its saved Views only take a State category), so the link names the State.
    const link = screen.getByRole('link', { name: 'View tickets in this state' })
    expect(link.getAttribute('href')).toMatch(/^\/w\/[^/]+\/search\?tab=ticket&state=[^&]+$/)
    expect(link.getAttribute('href')).toContain(`state=doing`)
  })

  it('says in the delete question that archived and trashed tickets block too, and shows the refusal there (PFI-258)', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ states: [...definition().states, state('held', 'Held', 4, 'IN_PROGRESS')] }))
    api.deleteWorkflowState.mockRejectedValue(new ApiError(409, 'state_in_use', 'in use', { tickets: 2 }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Held' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Held' }))
    const question = await screen.findByRole('dialog', { name: 'Delete' })
    expect(within(question).getByText(/in the archive or trash also block/)).toBeTruthy()
    fireEvent.click(within(question).getByRole('button', { name: 'Delete' }))
    expect((await within(question).findByRole('alert')).textContent).toContain('This state has 2 ticket(s)')
    // Asking again starts without the old answer.
    fireEvent.click(within(question).getByRole('button', { name: 'Go back' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete Held' }))
    expect(within(await screen.findByRole('dialog', { name: 'Delete' })).queryByRole('alert')).toBeNull()
  })

  it('blocks deleting the start state and the last Done state', async () => {
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    expect(screen.getByText(/The start state cannot be deleted/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Select state Done' }))
    expect(screen.getByText('The last Done state cannot be deleted.')).toBeTruthy()
  })

  it('shows a read-only list to someone who cannot manage it, without edit controls', async () => {
    api.getProjectWorkflow.mockResolvedValue(definition({ canManage: false }))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    expect((screen.getByRole('textbox', { name: 'Name of Todo' }) as HTMLInputElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Delete Todo' })).toBeNull()
    expect(screen.queryByRole('form')).toBeNull()
    expect(screen.getByRole('heading', { name: 'View workflow' })).toBeTruthy()
  })

  it('is read-only in an archived Project and says that the Project is archived, not that only admins edit (PFI-156)', async () => {
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [{ id: 'p', name: 'Alpha', archivedAt: '2026-12-01T00:00:00Z', canManage: true }] })
    api.getProjectWorkflow.mockResolvedValue(definition({ canManage: false }))
    mount()
    expect(await screen.findByText(/This Project is archived, so its workflow can be read here but not changed/)).toBeTruthy()
    expect(screen.queryByText(/Project admins edit transitions/)).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    expect((screen.getByRole('textbox', { name: 'Name of Todo' }) as HTMLInputElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Add state/i })).toBeNull()
  })

  it('locks editing when the Project is archived while the page is open, without sending anything more', async () => {
    api.updateWorkflowState.mockRejectedValue(new ApiError(409, 'project_archived', 'archived'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of Todo' }), { target: { value: 'Backlog' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/You can no longer edit this workflow/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(api.updateWorkflowState).toHaveBeenCalledTimes(1)
  })

  it('locks editing when the right is gone, without sending anything more', async () => {
    api.updateWorkflowState.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Select state Todo' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name of Todo' }), { target: { value: 'Backlog' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/You can no longer edit this workflow/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(api.updateWorkflowState).toHaveBeenCalledTimes(1)
  })

  it('offers to remove draft transitions that point at a deleted state', async () => {
    api.getProjectWorkflow.mockResolvedValue({ ...definition(), draft: { baseVersion: 3, updatedAt: 'x', body: { mode: 'FLEXIBLE', transitions: [{ name: 'Gone', fromStatusId: 'ghost', toStatusId: 'doing', typeIds: null, hierarchyKinds: null, rules: [] }] } } })
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove those 1 transition(s) from the draft' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove those 1 transition(s) from the draft' })).toBeNull())
  })

  it('shows the list instead of the graph on a phone and says so', async () => {
    const original = window.matchMedia
    window.matchMedia = ((query: string) => ({ matches: query.includes('640'), media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia
    try {
      await mountTransitions()
      expect(await screen.findByText('On a narrow screen the list is shown instead of the graph.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Graph' })).toBeNull()
    } finally {
      window.matchMedia = original
    }
  })
})
