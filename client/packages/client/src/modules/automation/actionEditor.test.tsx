import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSpace: vi.fn(),
  getProjectBoard: vi.fn(),
  getProjectLabels: vi.fn(),
  getProjectTicketTypes: vi.fn(),
  getProjectPlanning: vi.fn(),
  listPeople: vi.fn(),
  getProjectMembers: vi.fn(),
  searchDirectory: vi.fn(),
  search: vi.fn(),
  getTicket: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { ActionsEditor } from './ActionEditor'
import { newAction, type Action } from './model'
import { fillExamples } from './exampleValues'
import { renderWithProviders } from '../../test/renderWithProviders'

function mount(initial: Action[]) {
  const changes: Action[][] = []
  const view = renderWithProviders(<Harness initial={initial} onChange={(next) => changes.push(next)} />)
  return { changes, view }
}

import { useState } from 'react'
function Harness({ initial, onChange }: { initial: Action[]; onChange: (next: Action[]) => void }) {
  const [actions, setActions] = useState(initial)
  return <ActionsEditor workspaceId="w" projectIds={['p1']} variables={['actor.id', 'ticket.key']} actions={actions} onChange={(next) => { setActions(next); onChange(next) }} />
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: true }], channels: [{ id: 'c1', name: 'general' }], dms: [] })
  api.getProjectBoard.mockResolvedValue({ projectId: 'p1', states: [{ id: 's1', name: 'Todo' }, { id: 's2', name: 'Doing' }], columns: [], canEdit: true, canManageWorkflow: true, workflowVersion: 1 })
  api.getProjectLabels.mockResolvedValue([{ id: 'l1', name: 'Bug', color: null }, { id: 'l2', name: 'Docs', color: null }])
  api.getProjectTicketTypes.mockResolvedValue([{ id: 't1', name: 'Feature', color: null }])
  api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [{ id: 'sp1', name: 'Sprint 1', state: 'ACTIVE' }], milestones: [] })
  api.listPeople.mockResolvedValue([{ userId: 'u1', displayName: 'Mina', state: 'ACTIVE', teams: [] }, { userId: 'u9', displayName: 'Outsider', state: 'ACTIVE', teams: [] }])
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'Mina', role: 'EDITOR' }])
  api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', person: { id: 'u1', displayName: 'Mina' } }] })
})
afterEach(cleanup)

describe('Action picker', () => {
  it('groups actions by category and narrows them by a typed name', () => {
    mount([{ kind: 'comment', params: { text: 'x' } }])
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    for (const heading of ['Work', 'Planning', 'Messenger', 'Across projects']) expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search actions'), { target: { value: 'mirror' } })
    expect(screen.queryByRole('heading', { name: 'Work' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove a Mirror' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove a Mirror' }))
    expect(screen.getByText('Remove a Mirror')).toBeTruthy()
  })
})

describe('Typed action inputs', () => {
  it('sets, keeps or clears a due date, an estimate and a planned start, never as text', async () => {
    const { changes } = mount([{ kind: 'update_fields', params: {} }])
    const due = screen.getByLabelText('Due date')
    fireEvent.change(due, { target: { value: 'clear' } })
    expect(changes.at(-1)?.[0]?.params.dueOn).toBeNull()
    fireEvent.change(screen.getByLabelText('Estimate (in the project unit)'), { target: { value: 'set' } })
    fireEvent.change(await screen.findByLabelText('Value'), { target: { value: '3' } })
    expect(changes.at(-1)?.[0]?.params.estimate).toBe('3')
  })

  it('picks labels and a type by name from the project', async () => {
    const { changes } = mount([{ kind: 'update_fields', params: {} }])
    await screen.findByRole('option', { name: 'Feature' })
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 't1' } })
    expect(changes.at(-1)?.[0]?.params.typeId).toBe('t1')
    fireEvent.click(screen.getByRole('button', { name: 'Set labels' }))
    fireEvent.click(await screen.findByLabelText('Bug'))
    expect(changes.at(-1)?.[0]?.params.labelIds).toEqual(['l1'])
    fireEvent.change(screen.getByLabelText('Search labels'), { target: { value: 'doc' } })
    expect(screen.queryByLabelText('Bug')).toBeNull()
  })

  it('offers as assignee only the people of the Project the rule covers; the id is never typed (UI-2 C-12)', async () => {
    const { changes } = mount([{ kind: 'assign', params: {} }])
    fireEvent.change(screen.getByLabelText('Assignee'), { target: { value: 'person' } })
    const list = await screen.findByRole('combobox', { name: /^Choose a person/ })
    await screen.findByRole('option', { name: 'Mina' })
    expect(within(list).queryByRole('option', { name: 'Outsider' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: /person/i })).toBeNull()
    fireEvent.change(list, { target: { value: 'u1' } })
    await waitFor(() => expect(changes.at(-1)?.[0]?.params.assigneeId).toBe('u1'))
  })

  it('says that the Project\'s people could not be read, and reads them again on Retry', async () => {
    api.getProjectMembers.mockRejectedValueOnce(new Error('offline'))
    mount([{ kind: 'assign', params: {} }])
    fireEvent.change(screen.getByLabelText('Assignee'), { target: { value: 'person' } })
    const alert = await screen.findByRole('alert')
    expect(screen.queryByRole('combobox', { name: /^Choose a person/ })).toBeNull()
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('option', { name: 'Mina' })).toBeTruthy()
  })

  it('keeps showing a saved assignee who is not in the Project, and says so', async () => {
    mount([{ kind: 'assign', params: { assigneeId: 'u9' } }])
    expect(await screen.findByRole('option', { name: 'Outsider (not in the Project)' })).toBeTruthy()
  })

  it('creates a ticket in a chosen initial state', async () => {
    const { changes } = mount([{ kind: 'create_ticket', params: { title: 'T' } }])
    const status = await screen.findByLabelText('Initial status')
    // The select renders before the board's states arrive, and a value that is not an option yet is not selected (a user can only pick what is listed).
    await screen.findByRole('option', { name: 'Doing' })
    fireEvent.change(status, { target: { value: 's2' } })
    expect(changes.at(-1)?.[0]?.params.statusId).toBe('s2')
  })
})

async function textEditor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('.short-markdown-field textarea.md-textarea')
    if (!found) throw new Error('text editor not loaded')
    return found
  })
}

describe('Text format of a text action', () => {
  it('shows Plain for a rule without a format and writes the choice into the params', () => {
    const { changes } = mount([{ kind: 'comment', params: { text: 'x' } }])
    const format = screen.getByLabelText('Text format') as HTMLSelectElement
    expect(format.value).toBe('plain')
    expect(screen.getByText(/stay literal\. Line breaks are kept/)).toBeTruthy()
    fireEvent.change(format, { target: { value: 'markdown' } })
    expect(changes.at(-1)?.[0]?.params).toEqual({ text: 'x', format: 'markdown' })
    expect(screen.getByText(/never mentions a person/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Text format'), { target: { value: 'plain' } })
    expect(changes.at(-1)?.[0]?.params.format).toBe('plain')
  })

  it('sets, edits or keeps the description of a field update, in a chosen format (PFI-069 #1)', async () => {
    const { changes } = mount([{ kind: 'update_fields', params: { priority: 'HIGH' } }])
    expect(screen.queryByLabelText('Text format')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Set the description' }))
    expect(changes.at(-1)?.[0]?.params).toEqual({ priority: 'HIGH', description: '', format: 'markdown' })
    fireEvent.input(await textEditor(), { target: { value: 'Checked by {{actor.id}}' } })
    fireEvent.change(screen.getByLabelText('Text format'), { target: { value: 'markdown' } })
    expect(changes.at(-1)?.[0]?.params).toEqual({ priority: 'HIGH', description: 'Checked by {{actor.id}}', format: 'markdown' })
    expect(screen.getByText(/leave it empty to clear it/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Leave the description as it is' }))
    expect(changes.at(-1)?.[0]?.params).toEqual({ priority: 'HIGH' })
  })

  it('picks a parent or a related ticket by search, never by typing its id (PFI-069 #9)', async () => {
    api.search.mockResolvedValue({ results: [{ id: 't9', title: 'PFI-9 Login epic', kind: 'ticket' }] })
    api.getTicket.mockResolvedValue({ id: 't9', key: 'PFI-9', title: 'Login epic' })
    for (const [kind, key, label] of [['set_parent', 'parentId', /^Parent ticket/], ['add_relation', 'otherTicketId', /^The other ticket/]] as const) {
      const { changes } = mount([{ kind, params: {} }])
      fireEvent.change(screen.getByLabelText(label), { target: { value: 'login' } })
      fireEvent.click(await screen.findByRole('button', { name: 'PFI-9 Login epic' }))
      expect(changes.at(-1)?.[0]?.params).toEqual({ [key]: 't9' })
      expect(await screen.findByText(/Chosen: PFI-9 Login epic/)).toBeTruthy()
      expect(api.search).toHaveBeenLastCalledWith('w', { q: 'login', kind: 'ticket', limit: 8 })
      // A variable of the trigger can still be used.
      fireEvent.click(screen.getByRole('button', { name: 'Use a variable instead' }))
      fireEvent.change(screen.getByLabelText(label), { target: { value: '{{ticket.key}}' } })
      expect(changes.at(-1)?.[0]?.params).toEqual({ [key]: '{{ticket.key}}' })
      cleanup()
    }
  })

  it('is offered on every action that writes text and on no other (a notice is plain text only)', () => {
    for (const kind of ['comment', 'send_channel_message', 'create_ticket', 'create_subtask']) {
      mount([{ kind, params: {} }])
      expect(screen.getByLabelText('Text format'), kind).toBeTruthy()
      cleanup()
    }
    for (const kind of ['notify_user', 'archive']) {
      mount([{ kind, params: {} }])
      expect(screen.queryByLabelText('Text format'), kind).toBeNull()
      cleanup()
    }
  })

  it('previews a notice with example values and keeps it plain', () => {
    const { changes } = mount([{ kind: 'notify_user', params: { recipientId: '{{ticket.assignee}}', text: '', format: 'markdown' } }])
    fireEvent.change(screen.getByLabelText(/^Text/), { target: { value: 'Check {{ticket.key}} by {{actor.name}} *now*' } })
    expect(changes.at(-1)?.[0]?.params).toMatchObject({ text: 'Check {{ticket.key}} by {{actor.name}} *now*', format: 'plain' })
  })

  it('new text actions start as Markdown; the picker puts a variable at the caret and Preview shows example values only', async () => {
    const { changes } = mount([{ kind: 'comment', params: { text: 'Hello', format: 'markdown' } }])
    const box = await textEditor()
    box.setSelectionRange(5, 5)
    fireEvent.change(screen.getByLabelText('Insert variable'), { target: { value: 'ticket.key' } })
    await waitFor(() => expect(changes.at(-1)?.[0]?.params.text).toBe('Hello{{ticket.key}}'))
    expect(newAction('comment').params.format).toBe('markdown')
    expect(newAction('notify_user').params.format).toBe('plain')
    expect(fillExamples('see {{ticket.key}} {{nope}} {{ input.size }}', { prefix: null, words: { title: 't', person: 'p', actor: 'a', list: ['1', '2', '3'], status: 's', statusBefore: 'b' } })).toBe('see ABC-123 {{nope}} example')
  })
})

describe('Examples in the preview (PFI-118)', () => {
  const box = () => document.querySelector<HTMLElement>('[data-example-preview]')!
  function Scoped({ projectIds, text }: { projectIds: string[]; text: string }) {
    const [actions, setActions] = useState<Action[]>([{ kind: 'comment', params: { text, format: 'plain' } }])
    return <ActionsEditor workspaceId="w" projectIds={projectIds} variables={['ticket.key']} actions={actions} onChange={setActions} />
  }

  it('follows the one Project the person may see: its prefix and its name as written, made-up words in the screen language', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: '결제 Platform', ticketPrefix: 'PAY', teamIds: [], canManage: true }], channels: [], dms: [] })
    renderWithProviders(<Scoped projectIds={['p1']} text="{{ticket.key}} {{ticket.title}} {{ticket.url}}" />)
    await waitFor(() => expect(box().textContent).toContain('PAY-123 Polish the sign-in page wording /t/PAY-123'))
    expect(box().querySelector('[data-example-context]')?.textContent).toBe('Example keys follow the 결제 Platform Project; keys, titles and people are made up.')
  })

  it('in Korean, says the same in Korean and keeps the Project name untranslated', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Payments', ticketPrefix: 'PAY', teamIds: [], canManage: true }], channels: [], dms: [] })
    renderWithProviders(<Scoped projectIds={['p1']} text="{{ticket.key}} {{ticket.title}} {{ticket.assigneeName}}" />)
    await waitFor(() => expect(box().textContent).toContain('PAY-123 로그인 화면 문구 다듬기 김하늘'))
    expect(box().querySelector('[data-example-context]')?.textContent).toBe('예시 키는 Payments 프로젝트의 형식을 따르며, 키·제목·사람은 모두 가상입니다.')
  })

  it.each([
    ['several Projects', ['p1', 'p2']],
    ['no Project', []],
    ['a Project the person may not see', ['hidden']],
  ])('with %s shows the same neutral examples', async (_name, projectIds) => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Payments', ticketPrefix: 'PAY', teamIds: [], canManage: true }, { id: 'p2', name: 'Ops', ticketPrefix: 'OPS', teamIds: [], canManage: true }], channels: [], dms: [] })
    renderWithProviders(<Scoped projectIds={projectIds} text="{{ticket.key}}" />)
    await waitFor(() => expect(box().textContent).toContain('ABC-123'))
    expect(box().textContent).not.toMatch(/PAY|OPS|Payments|Ops/)
    expect(box().querySelector('[data-example-context]')?.textContent).toBe('Keys, titles and people in the examples are made up.')
  })

  it('shows ids where a run writes ids, and names the variable that gives the name where one exists', async () => {
    renderWithProviders(<Scoped projectIds={['p1']} text="{{ticket.status}} {{ticket.assignee}} {{actor.id}} {{ticket.assignee}}" />)
    await waitFor(() => expect(box().textContent).toContain('00000000-0000-4000-8000-000000000001'))
    expect([...box().querySelectorAll('[data-example-id]')].map((note) => note.textContent)).toEqual([
      '{{ticket.status}} is written as an id, not a name. Use {{ticket.statusName}} for the name.',
      '{{ticket.assignee}} is written as an id, not a name. Use {{ticket.assigneeName}} for the name.',
      '{{actor.id}} is written as an id, not a name. Use {{actor.name}} for the name.',
    ])
  })

  it('changes nothing in the rule when the examples change', async () => {
    const changes: Action[][] = []
    function Switching() {
      const [projectIds, setProjectIds] = useState(['p1'])
      const [actions, setActions] = useState<Action[]>([{ kind: 'comment', params: { text: '{{ticket.key}}', format: 'markdown' } }])
      return (
        <>
          <button type="button" onClick={() => setProjectIds(['p1', 'p2'])}>widen</button>
          <ActionsEditor workspaceId="w" projectIds={projectIds} variables={['ticket.key']} actions={actions} onChange={(next) => { changes.push(next); setActions(next) }} />
        </>
      )
    }
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Payments', ticketPrefix: 'PAY', teamIds: [], canManage: true }], channels: [], dms: [] })
    renderWithProviders(<Switching />)
    await waitFor(() => expect(box().textContent).toContain('PAY-123'))
    fireEvent.click(screen.getByRole('button', { name: 'widen' }))
    await waitFor(() => expect(box().textContent).toContain('ABC-123'))
    expect(changes, 'switching examples writes nothing to the rule').toEqual([])
  })
})
