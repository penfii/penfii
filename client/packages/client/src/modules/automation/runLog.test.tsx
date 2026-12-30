import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { ApiError } from '@penfii/api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  listAutomationRules: vi.fn(),
  listAutomationRuns: vi.fn(),
  listWorkspaceAutomationRuns: vi.fn(),
  getAutomationRun: vi.fn(),
  getAutomationRule: vi.fn(),
  listAutomationTemplates: vi.fn(),
  listAutomationOwnerCandidates: vi.fn(),
  createAutomationRule: vi.fn(),
  createAutomationRuleFromTemplate: vi.fn(),
  previewAutomationRule: vi.fn(),
  search: vi.fn(),
  getSpace: vi.fn(),
  listWorkspaces: vi.fn(),
  getProjectBoard: vi.fn(),
  getProjectLabels: vi.fn(),
  listPeople: vi.fn(),
  me: vi.fn(),
  searchDirectory: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { AutomationScreen } from './AutomationScreen'

const run = (over: Record<string, unknown> = {}) => ({
  id: 'run1', ruleId: 'r1', ruleName: 'Escalate', versionNo: 2, triggerKind: 'EVENT', state: 'FAILED', stateReason: null, targetTicketId: 't', targetTicketKey: 'PFI-1',
  triggeredByName: 'Ann', depth: 0, createdAt: '2026-12-09T00:00:00Z', finishedAt: null, ...over,
})
const rule = (over: Record<string, unknown> = {}) => ({
  id: 'r1', workspaceId: 'w', scopeKind: 'PROJECT', projectId: 'p1', name: 'Escalate', description: null, ownerUserId: 'u', ownerName: 'Owner',
  state: 'ACTIVE', suspendedReason: null, activeVersionNo: 2, triggerKind: 'EVENT', draftRevision: 1, hasUnpublishedChanges: false, recentProblems: { count: 0, windowDays: 7, since: '2026-12-02T00:00:00Z', latestAt: null, lastFinishedState: null }, updatedAt: '2026-12-09T00:00:00Z', ...over,
})

function Where() {
  const location = useLocation()
  return <output data-testid="where">{`${location.pathname}${location.search}`}</output>
}

function renderAt(entry: string | { pathname: string; state: unknown }) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Where />
          <Routes>
            <Route path="/w/:workspaceId/automation" element={<AutomationScreen />} />
            <Route path="/w/:workspaceId/automation/:ruleId" element={<AutomationScreen />} />
            <Route path="/w/:workspaceId/settings/admin/automation" element={<p>settings category</p>} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
}

// jsdom does not scroll; give every element a scroll position of its own so a restored position can be read back.
const scrolled = new WeakMap<Element, number>()

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get() { return scrolled.get(this) ?? 0 }, set(value: number) { scrolled.set(this, value) } })
  for (const fn of Object.values(api)) fn.mockReset()
  api.listAutomationRules.mockResolvedValue({ rules: [rule(), rule({ id: 'r2', name: 'Weekly' })] })
  api.listAutomationRuns.mockResolvedValue({ runs: [run()] })
  api.listWorkspaceAutomationRuns.mockResolvedValue({ runs: [run(), run({ id: 'run2', ruleId: 'r2', ruleName: 'Weekly', state: 'SUCCEEDED' })] })
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: true }], channels: [], dms: [] })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'OWNER' }])
  api.getProjectBoard.mockResolvedValue({ projectId: 'p1', states: [{ id: 's1', name: 'Todo' }, { id: 's2', name: 'Done' }], columns: [], canEdit: true, canManageWorkflow: true, workflowVersion: 1 })
  api.getProjectLabels.mockResolvedValue([])
  api.listPeople.mockResolvedValue([])
  api.listAutomationTemplates.mockResolvedValue({ templates: [] })
  api.me.mockResolvedValue({ id: 'me', displayName: 'Mina' })
  api.searchDirectory.mockResolvedValue({ results: [] })
})
afterEach(cleanup)

describe('Run log', () => {
  it('lists the runs of every rule with the rule\'s name and opens a rule from them', async () => {
    renderAt('/w/w/automation/runs')
    expect(await screen.findByRole('link', { name: 'Weekly' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Escalate' })).toBeTruthy()
    expect(api.listWorkspaceAutomationRuns).toHaveBeenCalledWith('w', { limit: 100, ruleId: undefined, state: undefined, from: undefined })
  })

  it('offers "All failures and blocks" as one result and asks the server for exactly that set (PFI-128)', async () => {
    renderAt('/w/w/automation/runs?result=PROBLEMS&period=7d')
    await screen.findByRole('link', { name: 'Weekly' })
    const result = screen.getByLabelText<HTMLSelectElement>('Result')
    expect(result.value).toBe('PROBLEMS')
    expect([...result.options].map((option) => option.textContent).slice(0, 2)).toEqual(['All', 'All failures and blocks'])
    await waitFor(() => expect(api.listWorkspaceAutomationRuns.mock.calls.at(-1)![1]).toMatchObject({ state: 'PROBLEMS' }))
  })

  it('asks the server for one result, one rule and a period, and keeps them in the address', async () => {
    renderAt('/w/w/automation/runs')
    await screen.findByRole('link', { name: 'Weekly' })
    fireEvent.change(screen.getByLabelText('Result'), { target: { value: 'FAILED' } })
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '7d' } })
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w/automation/runs?result=FAILED&period=7d'))
    fireEvent.change(await screen.findByLabelText('Rule'), { target: { value: 'r2' } })
    await waitFor(() => {
      const last = api.listWorkspaceAutomationRuns.mock.calls.at(-1)![1]
      expect(last).toMatchObject({ ruleId: 'r2', state: 'FAILED' })
      expect(Number.isNaN(Date.parse(last.from))).toBe(false)
      expect(Date.parse(last.from)).toBeLessThan(Date.now())
    })
  })

  it('opens at the filters in the address and says when nothing matches them', async () => {
    api.listWorkspaceAutomationRuns.mockResolvedValue({ runs: [] })
    renderAt('/w/w/automation/runs?result=BLOCKED_PERMISSION')
    expect(await screen.findByText('No run matches.')).toBeTruthy()
    expect((screen.getByLabelText('Result') as HTMLSelectElement).value).toBe('BLOCKED_PERMISSION')
    expect(api.listWorkspaceAutomationRuns.mock.calls[0]![1]).toMatchObject({ state: 'BLOCKED_PERMISSION' })
  })

  it('returns to the same scroll position when the screen is opened again with the same filters', async () => {
    const first = renderAt('/w/w/automation/runs?result=FAILED')
    await screen.findByRole('link', { name: 'Weekly' })
    const page = first.container.querySelector('.page-scroll') as HTMLElement
    page.scrollTop = 240
    fireEvent.scroll(page)
    first.unmount()
    const again = renderAt('/w/w/automation/runs?result=FAILED')
    await screen.findByRole('link', { name: 'Weekly' })
    await waitFor(() => expect((again.container.querySelector('.page-scroll') as HTMLElement).scrollTop).toBe(240))
    again.unmount()
    // Other filters are another place: they start at the top.
    const other = renderAt('/w/w/automation/runs?result=SUCCEEDED')
    await screen.findByRole('link', { name: 'Weekly' })
    expect((other.container.querySelector('.page-scroll') as HTMLElement).scrollTop).toBe(0)
  })

  it('goes back to the log with its filters from a rule opened from it', async () => {
    api.getAutomationRule.mockResolvedValue({
      ...rule(), draft: { schema: 1, trigger: { kind: 'EVENT', eventKind: 'ticket.updated' }, branches: [{ name: '', actions: [{ kind: 'comment', params: { text: 'x' } }] }], scope: { projectIds: ['p1'], channelIds: [], disclosureChannelIds: [] } },
      activeVersion: null, approval: null, approvalValid: null,
    })
    renderAt('/w/w/automation/runs?result=FAILED')
    fireEvent.click(await screen.findByRole('link', { name: 'Weekly' }))
    expect(await screen.findByRole('link', { name: '← List' })).toBeTruthy()
    fireEvent.click(screen.getByRole('link', { name: '← List' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/w/w/automation/runs?result=FAILED'))
  })
})

describe('Run history of one rule', () => {
  const detail = () => ({
    ...rule(), draft: { schema: 1, trigger: { kind: 'EVENT', eventKind: 'ticket.updated' }, branches: [{ name: '', actions: [{ kind: 'comment', params: { text: 'x' } }] }], scope: { projectIds: ['p1'], channelIds: [], disclosureChannelIds: [] } },
    activeVersion: null, approval: null, approvalValid: null,
  })

  it('filters by result and period', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /History/ }))
    expect(await screen.findByText('PFI-1')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Result'), { target: { value: 'PARTIAL' } })
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '1d' } })
    await waitFor(() => {
      const last = api.listAutomationRuns.mock.calls.at(-1)!
      expect(last[0]).toBe('r1')
      expect(last[1]).toMatchObject({ state: 'PARTIAL' })
      expect(typeof last[1].from).toBe('string')
    })
  })
})

describe('Private targets in the run history (design §History, 비공개 대상)', () => {
  it('names a hidden target as private, never as no ticket, and counts the masked steps', async () => {
    api.listWorkspaceAutomationRuns.mockResolvedValue({ runs: [
      run({ id: 'hidden', targetTicketId: null, targetTicketKey: null, targetHidden: true }),
      run({ id: 'none', ruleId: 'r2', ruleName: 'Weekly', triggerKind: 'SCHEDULE', targetTicketId: null, targetTicketKey: null }),
    ] })
    api.getAutomationRun.mockResolvedValue({
      run: run({ id: 'hidden', targetTicketId: null, targetTicketKey: null, targetHidden: true }), conditionResult: null, canRetry: false,
      steps: [
        { stepNo: 1, actionKind: 'comment', state: 'SUCCEEDED', errorCode: null, paramsResolved: null, resultRefs: [], masked: true },
        { stepNo: 2, actionKind: 'send_channel_message', state: 'SUCCEEDED', errorCode: null, paramsResolved: null, resultRefs: [], masked: true },
        { stepNo: 3, actionKind: 'notify_user', state: 'SUCCEEDED', errorCode: null, paramsResolved: {}, resultRefs: [] },
      ],
    })
    renderAt('/w/w/automation/runs')
    const rows = await screen.findAllByRole('listitem')
    const hidden = rows.find((row) => within(row).queryByRole('link', { name: 'Escalate' }))!
    const none = rows.find((row) => within(row).queryByRole('link', { name: 'Weekly' }))!
    expect(within(hidden).getByText('Private target')).toBeTruthy()
    expect(within(hidden).queryByText('(no ticket)')).toBeNull()
    expect(within(none).getByText('(no ticket)')).toBeTruthy()
    fireEvent.click(within(hidden).getByRole('button', { name: 'Steps' }))
    expect(await within(hidden).findByText(/Private targets: 2\./)).toBeTruthy()
    const steps = within(hidden).getAllByRole('listitem')
    expect(steps.map((step) => within(step).queryByText('Private target') !== null)).toEqual([true, true, false])
  })
})

describe('Why a run failed, in words (PR-19)', () => {
  it('names the action and says what went wrong and what to check, keeping the code as a detail', async () => {
    const failed = run({ id: 'f', state: 'FAILED', stateReason: 'validation', targetTicketKey: 'PFI-9' })
    api.listWorkspaceAutomationRuns.mockResolvedValue({ runs: [failed] })
    api.getAutomationRun.mockResolvedValue({ run: failed, conditionResult: null, canRetry: true, steps: [
      { stepNo: 1, actionKind: 'assign', state: 'FAILED', errorCode: 'validation', paramsResolved: {}, resultRefs: [] },
      { stepNo: 2, actionKind: 'comment', state: 'SKIPPED', errorCode: null, paramsResolved: {}, resultRefs: [] },
      { stepNo: 3, actionKind: 'change_status', state: 'BLOCKED', errorCode: 'invalid_statusId', paramsResolved: {}, resultRefs: [] },
      { stepNo: 4, actionKind: 'comment', state: 'FAILED', errorCode: 'missing_variable:event.before.assignee', paramsResolved: {}, resultRefs: [] },
      { stepNo: 5, actionKind: 'comment', state: 'FAILED', errorCode: 'something_new', paramsResolved: {}, resultRefs: [] },
    ] })
    renderAt('/w/w/automation/runs')
    const row = (await screen.findAllByRole('listitem'))[0]!
    expect(within(row).getByText('A value in a step was not accepted.')).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { name: 'Steps' }))
    const steps = await within(row).findAllByRole('listitem')
    expect(steps[0]!.textContent).toContain('Assign — Failed')
    expect(steps[0]!.textContent).toContain('The person could not be assigned. Check that they can still open this project, directly or through a Team.')
    expect(steps[1]!.textContent).toContain('Add a comment — Skipped')
    expect(steps[2]!.textContent).toContain('The status chosen in this step no longer exists. Open the rule and choose it again.')
    expect(steps[3]!.textContent).toContain('event.before.assignee had no value for this ticket.')
    // A code without a sentence yet is still shown, not hidden.
    expect(within(steps[4]!).getByText('something_new')).toBeTruthy()
    expect(within(steps[0]!).getByText('validation')).toBeTruthy()
  })
})

describe('A trashed target in the run history', () => {
  it('keeps the key and says In the trash, in the list and in the detail', async () => {
    const trashed = run({ id: 'gone', targetTicketKey: 'PFI-7', targetTrashed: true })
    api.listWorkspaceAutomationRuns.mockResolvedValue({ runs: [trashed, run({ id: 'live', ruleId: 'r2', ruleName: 'Weekly', targetTicketKey: 'PFI-8' })] })
    api.getAutomationRun.mockResolvedValue({ run: trashed, conditionResult: null, canRetry: false, steps: [{ stepNo: 1, actionKind: 'comment', state: 'SUCCEEDED', errorCode: null, paramsResolved: {}, resultRefs: [] }] })
    renderAt('/w/w/automation/runs')
    const rows = await screen.findAllByRole('listitem')
    const gone = rows.find((row) => within(row).queryByRole('link', { name: 'Escalate' }))!
    const live = rows.find((row) => within(row).queryByRole('link', { name: 'Weekly' }))!
    expect(within(gone).getByText(/PFI-7/)).toBeTruthy()
    expect(within(gone).getByText('In the trash')).toBeTruthy()
    expect(within(gone).queryByText('Private target')).toBeNull()
    expect(within(live).queryByText('In the trash')).toBeNull()
    fireEvent.click(within(gone).getByRole('button', { name: 'Steps' }))
    expect(await within(gone).findByText(/Target PFI-7:/)).toBeTruthy()
    expect(within(gone).getAllByText('In the trash')).toHaveLength(2)
  })
})

describe('Rule list', () => {
  it('goes back to the Settings category it was opened from', async () => {
    renderAt({ pathname: '/w/w/automation', state: { returnTo: { to: '/w/w/settings/admin/automation', state: null } } })
    fireEvent.click(await screen.findByRole('button', { name: '← Settings' }))
    expect(await screen.findByText('settings category')).toBeTruthy()
  })

  it('has no way back to Settings when it was opened directly', async () => {
    renderAt('/w/w/automation')
    await screen.findByText('Weekly')
    expect(screen.queryByRole('button', { name: '← Settings' })).toBeNull()
  })

  it('opens the run log and keeps the way back to Settings through it', async () => {
    renderAt({ pathname: '/w/w/automation', state: { returnTo: { to: '/w/w/settings/admin/automation', state: null } } })
    fireEvent.click(await screen.findByRole('link', { name: 'Run log' }))
    expect(await screen.findByRole('link', { name: 'Weekly' })).toBeTruthy()
    fireEvent.click(screen.getByRole('link', { name: '← List' }))
    expect(await screen.findByRole('button', { name: '← Settings' })).toBeTruthy()
  })
})

describe('New rule', () => {
  it('suggests a name, avoids one that is taken, and starts the owner as the person making it', async () => {
    api.createAutomationRule.mockResolvedValue({ id: 'new' })
    api.getAutomationRule.mockReturnValue(new Promise(() => {}))
    api.listAutomationRules.mockResolvedValue({ rules: [rule({ name: 'Alpha automation rule' })] })
    renderAt('/w/w/automation')
    fireEvent.click(await screen.findByRole('button', { name: 'New rule' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/Owner: you \(Mina\) — recommended/)).toBeTruthy()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Alpha automation rule 2' }))
    expect((within(dialog).getByLabelText(/^Name/) as HTMLInputElement).value).toBe('Alpha automation rule 2')
    fireEvent.change(within(dialog).getByLabelText('Description (optional)'), { target: { value: 'Escalates' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createAutomationRule).toHaveBeenCalled())
    expect(api.createAutomationRule.mock.calls[0]![0]).toMatchObject({ name: 'Alpha automation rule 2', description: 'Escalates', ownerUserId: undefined })
  })

  it('starts a new rule in its maker\'s time zone (UI-3 A-1)', async () => {
    api.me.mockResolvedValue({ id: 'u', displayName: 'Mina', timeZone: 'Pacific/Chatham' })
    api.createAutomationRule.mockResolvedValue({ id: 'new' })
    api.getAutomationRule.mockReturnValue(new Promise(() => {}))
    renderAt('/w/w/automation')
    fireEvent.click(await screen.findByRole('button', { name: 'New rule' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByText(/Owner: you \(Mina\)/)
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: 'Zoned' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createAutomationRule).toHaveBeenCalled())
    expect(api.createAutomationRule.mock.calls[0]![0]).toMatchObject({ definition: { settings: { timeZone: 'Pacific/Chatham' } } })
  })

  it('says the server\'s own 400 sentence under the description when the server refuses it (PFI-140)', async () => {
    api.createAutomationRule.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'description must be at most 2000 characters'))
    api.getAutomationRule.mockReturnValue(new Promise(() => {}))
    renderAt('/w/w/automation')
    fireEvent.click(await screen.findByRole('button', { name: 'New rule' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: 'Drifted' } })
    const description = within(dialog).getByLabelText('Description (optional)')
    fireEvent.change(description, { target: { value: 'short enough for this client' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    const said = await within(dialog).findByText('description must be at most 2000 characters')
    expect(said.getAttribute('role')).toBe('alert')
    // It is the description's own message, tied to it, and the generic one is not said as well.
    expect(description.getAttribute('aria-describedby')).toContain(said.id)
    expect(within(dialog).queryByText('That did not work. Please try again.')).toBeNull()
    // Typing again takes it away.
    fireEvent.change(description, { target: { value: 'shorter' } })
    expect(within(dialog).queryByText('description must be at most 2000 characters')).toBeNull()
  })

  it('creates the rule for the owner that was found by name among those who may own it (PFI-066 #9)', async () => {
    api.createAutomationRule.mockResolvedValue({ id: 'new' })
    api.getAutomationRule.mockReturnValue(new Promise(() => {}))
    // The workspace directory would offer anyone; the owner list comes from the server's candidates only.
    api.searchDirectory.mockResolvedValue({ results: [{ type: 'person', person: { id: 'u3', displayName: 'Jun Member', username: 'junm' } }] })
    api.listAutomationOwnerCandidates.mockResolvedValue({ people: [{ id: 'u2', displayName: 'Jun Park', username: 'jun' }] })
    renderAt('/w/w/automation')
    fireEvent.click(await screen.findByRole('button', { name: 'New rule' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText(/^Name/), { target: { value: 'Mine' } })
    fireEvent.change(within(dialog).getByLabelText(/^Find an owner/), { target: { value: 'Jun' } })
    fireEvent.click(await within(dialog).findByRole('button', { name: /Jun Park/ }))
    expect(within(dialog).queryByRole('button', { name: /Jun Member/ })).toBeNull()
    expect(api.listAutomationOwnerCandidates).toHaveBeenLastCalledWith('w', { projectId: 'p1', q: 'Jun' })
    expect(within(dialog).getByText(/Owner: Jun Park/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createAutomationRule).toHaveBeenCalled())
    expect(api.createAutomationRule.mock.calls[0]![0]).toMatchObject({ ownerUserId: 'u2' })
  })
})

describe('New rule from a template (M28)', () => {
  const templateDescription = 'When a ticket reaches the chosen status, places a Mirror of it in the first column of the chosen project\'s board. The ticket stays here; the Mirror counts nothing there.'
  const catalog = { templates: [
    { id: 'assign_on_status', name: 'Assign', description: 'd', triggerKind: 'EVENT', inputs: [{ name: 'statusId', kind: 'STATUS', required: true }, { name: 'assigneeId', kind: 'USER', required: true }] },
    { id: 'recurring_task', name: 'Recurring task', description: 'd', triggerKind: 'SCHEDULE', inputs: [{ name: 'title', kind: 'TEXT', required: true }, { name: 'assigneeId', kind: 'USER', required: false }, { name: 'timeZone', kind: 'TEXT', required: false }] },
    { id: 'qa_mirror', name: 'QA', description: 'd', triggerKind: 'EVENT', inputs: [{ name: 'statusId', kind: 'STATUS', required: true }, { name: 'projectId', kind: 'PROJECT', required: true }] },
  ] }
  beforeEach(() => {
    api.listAutomationTemplates.mockResolvedValue(catalog)
    api.getSpace.mockResolvedValue({ teams: [], channels: [], dms: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: true }, { id: 'p2', name: 'QA board', teamIds: [], canManage: true }] })
    api.createAutomationRuleFromTemplate.mockResolvedValue({ id: 'new' })
    api.getAutomationRule.mockReturnValue(new Promise(() => {}))
  })

  it('asks a workspace administrator for the other project of a cross-project template, never this one', async () => {
    renderAt('/w/w/automation')
    fireEvent.click(await screen.findByRole('button', { name: 'New rule' }))
    const dialog = await screen.findByRole('dialog')
    const template = await within(dialog).findByLabelText(/^Template/) as HTMLSelectElement
    await within(dialog).findByRole('option', { name: 'Show on the QA board at a status' })
    expect([...template.options].map((option) => option.text)).toContain('Recurring task')
    fireEvent.change(template, { target: { value: 'qa_mirror' } })
    expect(within(dialog).getByText(/workspace administrator creates and approves it/)).toBeTruthy()
    const other = within(dialog).getByLabelText(/^Other project/) as HTMLSelectElement
    expect([...other.options].map((option) => option.text)).toEqual(['Choose…', 'QA board'])
    fireEvent.change(other, { target: { value: 'p2' } })
    await within(dialog).findByRole('option', { name: 'Done' })
    fireEvent.change(within(dialog).getByLabelText(/^Status/), { target: { value: 's2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(api.createAutomationRuleFromTemplate).toHaveBeenCalled())
    expect(api.createAutomationRuleFromTemplate.mock.calls[0]).toEqual(['qa_mirror', expect.objectContaining({ projectId: 'p1', inputs: { projectId: 'p2', statusId: 's2' } })])
    // UI-2 R-17: nor an English name of the server's beside the translated description: the suggested one is sent.
    expect((api.createAutomationRuleFromTemplate.mock.calls[0]![1] as { name?: string }).name).toBe('Show on the QA board at a status')
    // UI-1-S-10: with no description of the person's own, the rule keeps the one they read here, not the server's English.
    expect((api.createAutomationRuleFromTemplate.mock.calls[0]![1] as { description?: string }).description).toBe(templateDescription)
  })

  it('does not offer a cross-project template to someone who manages only a project', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
    renderAt('/w/w/automation')
    fireEvent.click(await screen.findByRole('button', { name: 'New rule' }))
    const dialog = await screen.findByRole('dialog')
    const template = await within(dialog).findByLabelText(/^Template/) as HTMLSelectElement
    await within(dialog).findByRole('option', { name: 'Recurring task' })
    expect([...template.options].map((option) => option.value)).toEqual(['', 'assign_on_status', 'recurring_task'])
  })
})

describe('Preview with an example change', () => {
  const detail = () => ({
    ...rule({ state: 'DRAFT', activeVersionNo: null }), draft: { schema: 1, trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' }, branches: [{ name: '', actions: [{ kind: 'comment', params: { text: 'x' } }] }], scope: { projectIds: ['p1'], channelIds: [], disclosureChannelIds: [] } },
    activeVersion: null, approval: null, approvalValid: null,
  })
  const open = async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.search.mockResolvedValue({ results: [{ id: 't1', title: 'Fix login', kind: 'ticket' }] })
    api.previewAutomationRule.mockResolvedValue({ ticketKey: 'PFI-1', outcome: 'WOULD_RUN', note: null, branches: [], actions: [] })
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /Preview/ }))
    fireEvent.change(await screen.findByLabelText(/Find a ticket/), { target: { value: 'login' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Fix login' }))
  }

  it('sends the chosen field with its before and after values', async () => {
    await open()
    fireEvent.change(screen.getByLabelText('Changed field'), { target: { value: 'status' } })
    await waitFor(() => expect(screen.getAllByRole('option', { name: 'Done' })).toHaveLength(2))
    fireEvent.change(screen.getByLabelText('Before'), { target: { value: 's1' } })
    fireEvent.change(screen.getByLabelText('After'), { target: { value: 's2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() => expect(api.previewAutomationRule).toHaveBeenCalledWith('r1', 't1', { field: 'status', before: 's1', after: 's2' }))
  })

  it('sends no example when none is set', async () => {
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() => expect(api.previewAutomationRule).toHaveBeenCalledWith('r1', 't1', null))
  })
})

describe('Steps of a run that has ended (PFI-309)', () => {
  const step = (stepNo: number, state: string) => ({ stepNo, actionKind: stepNo === 1 ? 'change_status' : 'comment', state, errorCode: null, paramsResolved: null, resultRefs: {}, masked: false })
  const open = async (state: string) => {
    api.listWorkspaceAutomationRuns.mockResolvedValue({ runs: [run({ state })] })
    api.getAutomationRun.mockResolvedValue({ run: run({ state }), steps: [step(1, 'RUNNING'), step(2, 'PENDING')], conditionResult: null, canRetry: false })
    renderAt('/w/w/automation/runs')
    fireEvent.click(await screen.findByRole('button', { name: 'Steps' }))
    return await waitFor(() => {
      const steps = [...document.querySelectorAll('.automation-run-steps li')]
      expect(steps).toHaveLength(2)
      return steps
    })
  }

  it('says that a step left running has an unconfirmed result, and that the next one did not run', async () => {
    const [first, second] = await open('BLOCKED_PERMISSION')
    expect(first!.textContent).toContain('Result unconfirmed')
    expect(first!.textContent).toContain("This step's change may have been applied. Check the target ticket's activity.")
    expect(second!.textContent).toContain('Not run')
    expect(screen.getByRole('link', { name: 'Open target ticket' }).getAttribute('href')).toBe('/w/w/tickets/PFI-1')
    // The general "cannot retry" reasons would be wrong here.
    expect(screen.queryByText(/It cannot be retried now/)).toBeNull()
  })

  it('leaves the steps of a run that is still going as they are', async () => {
    const [first, second] = await open('RUNNING')
    expect(first!.textContent).toContain('Running')
    expect(second!.textContent).toContain('Pending')
    expect(screen.queryByRole('link', { name: 'Open target ticket' })).toBeNull()
    expect(screen.getByText(/It cannot be retried now/)).toBeTruthy()
  })
})
