import { cleanup, fireEvent, screen, waitFor, act } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  listAutomationRules: vi.fn(),
  duplicateAutomationRule: vi.fn(),
  previewAutomationRule: vi.fn(),
  search: vi.fn(),
  getAutomationRule: vi.fn(),
  updateAutomationRule: vi.fn(),
  validateAutomationRule: vi.fn(),
  activateAutomationRule: vi.fn(),
  getSpace: vi.fn(),
  listWorkspaces: vi.fn(),
  getProjectBoard: vi.fn(),
  getProjectLabels: vi.fn(),
  listPeople: vi.fn(),
  me: vi.fn(),
  getProjectCalendar: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { AutomationScreen } from './AutomationScreen'
import { CONTEXTS, MULTI_CONTEXTS, PARENT_TARGET_ACTIONS, emptyDefinition, missingForActivation, normalize, retarget, usesDays, variableLabel, variablesFor, type Definition } from './model'
import { describeBranch, describeCondition, describeParams, describeTrigger } from './summary'
import { VariableText } from './VariableField'
import { renderWithProviders } from '../../test/renderWithProviders'

const summary = (over: Record<string, unknown> = {}) => ({
  id: 'r1', workspaceId: 'w', scopeKind: 'PROJECT', projectId: 'p1', name: 'Escalate', description: null, ownerUserId: 'u', ownerName: 'Owner',
  state: 'DRAFT', suspendedReason: null, suspendedTarget: null, activeVersionNo: null, triggerKind: 'EVENT', draftRevision: 1, hasUnpublishedChanges: false, recentProblems: { count: 0, windowDays: 7, since: '2026-12-02T00:00:00Z', latestAt: null, lastFinishedState: null }, updatedAt: '2026-12-09T00:00:00Z', ...over,
})
const detail = (over: Record<string, unknown> = {}) => ({
  ...summary(over),
  draft: { schema: 1, trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed' }, branches: [{ name: '', actions: [{ kind: 'comment', params: { text: 'hi' } }] }], scope: { projectIds: ['p1'], channelIds: [], disclosureChannelIds: [] } },
  activeVersion: null, approval: null, approvalValid: null,
})

// A rule the person may not open ends in a message with the way back, not "loading" for ever (QA review: a Viewer opening an
// admin's rule by its address saw 불러오는 중 indefinitely after the 403).
describe('a rule that cannot be opened', () => {
  it.each([403, 404])('says so after %i and offers the list', async (status) => {
    api.getAutomationRule.mockRejectedValue(new ApiError(status, status === 403 ? 'forbidden' : 'not_found', 'no'))
    renderAt('/w/w/automation/r1')
    expect((await screen.findByRole('alert')).textContent).toContain('This rule cannot be opened')
    expect(screen.getByRole('link', { name: '← List' })).toBeTruthy()
    expect(screen.queryByRole('status', { name: /loading/i })).toBeNull()
  })
})

function renderAt(path: string) {
  return renderWithProviders(
    <Routes>
      <Route path="/w/:workspaceId/automation" element={<AutomationScreen />} />
      <Route path="/w/:workspaceId/automation/:ruleId" element={<AutomationScreen />} />
    </Routes>,
    { route: path },
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.listAutomationRules.mockResolvedValue({ rules: [summary(), summary({ id: 'r2', name: 'Weekly', state: 'SUSPENDED', suspendedReason: 'APPROVAL_LOST' })] })
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: true }], channels: [], dms: [] })
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'OWNER' }])
  api.getProjectBoard.mockResolvedValue({ projectId: 'p1', states: [], columns: [], canEdit: true, canManageWorkflow: true, workflowVersion: 1 })
  api.getProjectLabels.mockResolvedValue([])
  api.listPeople.mockResolvedValue([])
  api.me.mockResolvedValue({ id: 'u', displayName: 'Mina', timeZone: null })
  api.getProjectCalendar.mockResolvedValue({ calendar: null, suggestion: null, canManage: true })
})
afterEach(cleanup)

describe('duplicating a rule from the list', () => {
  it.each([
    ['no answer came', new TypeError('Failed to fetch'), /we do not know whether it was made\. Look in the list first/],
    ['the server refuses', new ApiError(403, 'forbidden', 'no'), /That did not work/],
  ])('says what is known when %s, and reads the list again', async (_why, cause, text) => {
    api.duplicateAutomationRule.mockRejectedValue(cause)
    renderAt('/w/w/automation')
    fireEvent.click((await screen.findAllByRole('button', { name: 'Duplicate' }))[0]!)
    expect((await screen.findByRole('alert')).textContent).toMatch(text)
    await waitFor(() => expect(api.listAutomationRules.mock.calls.length).toBeGreaterThan(1))
  })
})

describe('Automation rule list', () => {
  it('lists the rules with their state and why a suspended one stopped', async () => {
    renderAt('/w/w/automation')
    expect(await screen.findByText('Escalate')).toBeTruthy()
    expect(screen.getAllByText('Suspended').some((el) => el.classList.contains('badge'))).toBe(true)
    expect(screen.getByText(/the approver lost the authority/)).toBeTruthy()
  })

  it('offers no new rule to someone who may make none, and says who can (PFI-258)', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: false }], channels: [], dms: [] })
    api.listAutomationRules.mockResolvedValue({ rules: [] })
    renderAt('/w/w/automation')
    expect(await screen.findByText('Workspace owners and admins, and Project admins, can create rules.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'New rule' })).toBeNull()
    expect(screen.queryByText('Create a rule to automate repetitive work.')).toBeNull()
  })

  it('says a rule stopped by an archived channel in its own words, names the channel only when the server did, and never says the approver lost the authority (PFI-178)', async () => {
    api.listAutomationRules.mockResolvedValue({ rules: [
      summary({ id: 'r1', name: 'Announce', state: 'SUSPENDED', suspendedReason: 'TARGET_ARCHIVED', suspendedTarget: { kind: 'CHANNEL', id: 'c1', name: 'release-notice' } }),
      summary({ id: 'r2', name: 'Announce more', state: 'SUSPENDED', suspendedReason: 'TARGET_ARCHIVED', suspendedTarget: { kind: 'CHANNEL', id: 'c2', name: null } }),
    ] })
    renderAt('/w/w/automation')
    expect(await screen.findByText(/The rule stopped because its channel #release-notice was archived\./)).toBeTruthy()
    expect(screen.getByText(/The rule stopped because a channel it writes to is archived or in the trash\./)).toBeTruthy()
    expect(screen.getAllByText(/Runs that were waiting are not sent/)).toHaveLength(2)
    expect(screen.queryByText(/approver lost the authority/)).toBeNull()
  })

  it('says in words how many runs of the last 7 days failed or were blocked, and links to exactly those runs (PFI-128)', async () => {
    const problems = (count: number, last: string | null) => ({ count, windowDays: 7, since: '2026-12-02T00:00:00Z', latestAt: count ? '2026-12-09T00:00:00Z' : null, lastFinishedState: last })
    api.listAutomationRules.mockResolvedValue({ rules: [
      summary({ id: 'r1', name: 'Blocked rule', state: 'SUSPENDED', suspendedReason: 'REPEATED_FAILURES', recentProblems: problems(3, 'BLOCKED_PERMISSION') }),
      summary({ id: 'r2', name: 'Recovered rule', recentProblems: problems(2, 'SUCCEEDED') }),
      summary({ id: 'r3', name: 'Quiet rule', recentProblems: problems(0, 'SUCCEEDED') }),
    ] })
    renderAt('/w/w/automation')
    expect(await screen.findByText('Last 7 days: 3 failure(s) or block(s)')).toBeTruthy()
    // Said in words, so it does not depend on colour; the icon is only decoration.
    expect(screen.getByText('Last 7 days: 2 failure(s) or block(s) · last run succeeded')).toBeTruthy()
    expect(screen.queryByText(/Last 7 days: 0/)).toBeNull()
    expect(screen.getAllByText(/last run succeeded/)).toHaveLength(1)
    expect(document.querySelectorAll('.automation-recent')).toHaveLength(2)
    expect(document.querySelector('.automation-recent-icon')?.getAttribute('aria-hidden')).toBe('true')
    // The link is named for its rule and opens that rule's history filtered to failures and blocks of the last 7 days.
    const link = screen.getByRole('link', { name: 'Run history of Blocked rule' })
    expect(link.getAttribute('href')).toBe('/w/w/automation/r1?tab=history&result=PROBLEMS&period=7d')
    expect(link.textContent).toBe('Run history')
  })

  it('shows a long description as a block of its own that the list cuts to two lines (PFI-140)', async () => {
    api.listAutomationRules.mockResolvedValue({ rules: [summary({ description: 'one\ntwo\nthree\nfour' })] })
    renderAt('/w/w/automation')
    const text = await screen.findByText((_, element) => element?.classList.contains('automation-rule-description') === true)
    expect(text.textContent).toBe('one\ntwo\nthree\nfour')
  })
})

describe('Rule Builder', () => {
  it('suggests the account and the project calendar time zone first for a schedule (PFI-067 #8)', async () => {
    api.getAutomationRule.mockResolvedValue({ ...detail(), draft: { ...detail().draft, trigger: { kind: 'SCHEDULE', every: { kind: 'DAILY' }, time: '09:00' } } })
    api.me.mockResolvedValue({ id: 'u', displayName: 'Mina', timeZone: 'Asia/Seoul' })
    api.getProjectCalendar.mockResolvedValue({ calendar: { version: 1, timeZone: 'Europe/Berlin' }, suggestion: null, canManage: true })
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /Settings/ }))
    const zone = (await screen.findByLabelText(/^Time zone/)) as HTMLInputElement
    await screen.findByRole('button', { name: 'Project calendar: Europe/Berlin' })
    expect(zone.placeholder).toBe('Asia/Seoul')
    const listed = [...document.querySelectorAll('#automation-time-zones option')].map((option) => (option as HTMLOptionElement).value)
    expect(listed.slice(0, 2)).toEqual(['Asia/Seoul', 'Europe/Berlin'])
    expect(listed.filter((value) => value === 'Asia/Seoul')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Project calendar: Europe/Berlin' }))
    expect(zone.value).toBe('Europe/Berlin')
    expect(api.getProjectCalendar).toHaveBeenCalledWith('p1')
  })


  it('lets an event or manually run rule choose the zone its days are counted in (UI-3 A-1)', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.me.mockResolvedValue({ id: 'u', displayName: 'Mina', timeZone: 'Asia/Seoul' })
    api.getProjectCalendar.mockResolvedValue({ calendar: null, suggestion: null, canManage: true })
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /Settings/ }))
    expect((await screen.findByLabelText(/^Time zone/) as HTMLInputElement).value).toBe('')
    expect(screen.getByText(/empty means UTC/)).toBeTruthy()
  })

  it('says that a saved rule without a zone counts its days in UTC, and only when it counts days (UI-3 A-1)', async () => {
    const dated = detail()
    dated.draft.branches[0]!.actions[0]!.params.text = 'as of {{today}}'
    api.getAutomationRule.mockResolvedValue(dated)
    renderAt('/w/w/automation/r1')
    expect(await screen.findByText(/days in its conditions and today are UTC days/)).toBeTruthy()
    expect(usesDays({ children: [{ context: 'CURRENT', field: 'dueOn', operator: 'overdue' }] })).toBe(true)
    expect(usesDays({ not: { context: 'CURRENT', field: 'priority', operator: 'is', value: 'HIGH' } })).toBe(false)
  })

  it('says nothing of UTC about a rule that counts no days', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    renderAt('/w/w/automation/r1')
    await screen.findByRole('tab', { name: /Settings/ })
    expect(screen.queryByText(/UTC days/)).toBeNull()
  })

  it('says a manually run rule without a button label in a sentence of its own (UI-3 A-2)', () => {
    const t = ((key: string) => key) as Parameters<typeof describeTrigger>[1]
    expect(describeTrigger({ kind: 'MANUAL', buttonLabel: '' } as Parameters<typeof describeTrigger>[0], t)).toBe('automation.sentence.whenManualPlain')
  })

  it('opens a rule just made with the focus in its name, not on the page', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    renderWithProviders(
      <MemoryRouter initialEntries={[{ pathname: '/w/w/automation/r1', state: { focusName: true } }]}>
        <Routes><Route path="/w/:workspaceId/automation/:ruleId" element={<AutomationScreen />} /></Routes>
      </MemoryRouter>,
    )
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement
    await waitFor(() => expect(document.activeElement).toBe(name))
  })

  it('offers a Sprint rule no condition on ticket fields in its branches', async () => {
    api.getAutomationRule.mockResolvedValue({ ...detail(), draft: { ...detail().draft, trigger: { kind: 'EVENT', eventKind: 'sprint.started' } } })
    renderAt('/w/w/automation/r1')
    await screen.findByLabelText('Name')
    fireEvent.click(screen.getByText('If', { exact: true }).closest<HTMLElement>('button, a, [role=tab]')!)
    expect(screen.getByText('A Sprint event has no ticket, so conditions on a ticket\'s fields never hold for it.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add a condition' })).toBeNull()
  })

  it('does not take the focus to the name when the rule is opened any other way', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    renderAt('/w/w/automation/r1')
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement
    expect(document.activeElement).not.toBe(name)
  })

  it('keeps the focus on Save draft after saving, and says it was saved', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.updateAutomationRule.mockResolvedValue(detail({ name: 'Escalate faster' }))
    renderAt('/w/w/automation/r1')
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Escalate faster' } })
    const save = screen.getByRole('button', { name: 'Save draft' })
    save.focus()
    fireEvent.click(save)
    expect((await screen.findByRole('status', { name: '' })).textContent).toMatch(/saved/i)
    expect(document.activeElement).toBe(save)
    expect(save.getAttribute('aria-disabled')).toBe('true')
    // Nothing is unsaved now: pressing it again sends nothing.
    fireEvent.click(save)
    expect(api.updateAutomationRule).toHaveBeenCalledTimes(1)
  })

  it('opens a long, many-line description whole, counts it as the server does and never cuts it (PFI-140)', async () => {
    const long = `${'가'.repeat(599)}\nsecond line\n${'👍'.repeat(40)}`
    api.getAutomationRule.mockResolvedValue(detail({ description: long }))
    api.updateAutomationRule.mockResolvedValue(detail({ description: long }))
    renderAt('/w/w/automation/r1')
    const box = (await screen.findByLabelText('Description (optional)')) as HTMLTextAreaElement
    expect(box.tagName).toBe('TEXTAREA')
    expect(box.value).toBe(long)
    expect(box.getAttribute('maxlength')).toBeNull()
    // 1,999 and 2,000 scalars (spaces around them are not counted) are fine; 2,001 is marked, kept and not sent.
    fireEvent.change(box, { target: { value: ` ${'👍'.repeat(1999)} ` } })
    expect(box.getAttribute('aria-invalid')).toBeNull()
    expect(screen.getByText('1,999 of 2,000 characters · 1 left')).toBeTruthy()
    fireEvent.change(box, { target: { value: ` ${'👍'.repeat(2000)} ` } })
    expect(box.getAttribute('aria-invalid')).toBeNull()
    fireEvent.change(box, { target: { value: `${'👍'.repeat(1999)}\n👍` } })
    expect(box.value).toBe(`${'👍'.repeat(1999)}\n👍`)
    expect(box.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText(/2,001 of 2,000 characters · 1 over the limit/)).toBeTruthy()
    const save = screen.getByRole('button', { name: 'Save draft' })
    fireEvent.click(save)
    await waitFor(() => expect(document.activeElement).toBe(box))
    expect(api.updateAutomationRule).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(box, { target: { value: `${long}\n끝` } })
    fireEvent.click(save)
    await waitFor(() => expect(api.updateAutomationRule).toHaveBeenCalledTimes(1))
    expect(api.updateAutomationRule.mock.calls[0]![1]).toMatchObject({ description: `${long}\n끝` })
  })

  it('says the server\'s own 400 sentence under the description when a save is refused although the client let it through (PFI-140)', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.updateAutomationRule.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'description must be at most 2000 characters'))
    renderAt('/w/w/automation/r1')
    const box = await screen.findByLabelText('Description (optional)')
    fireEvent.change(box, { target: { value: 'an older client let this through' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    const said = await screen.findByText('description must be at most 2000 characters')
    expect(said.getAttribute('role')).toBe('alert')
    expect(box.getAttribute('aria-describedby')).toContain(said.id)
    expect(screen.queryByText('That did not work. Please try again.')).toBeNull()
    // The person's text stays, and editing it clears the sentence.
    expect((box as HTMLTextAreaElement).value).toBe('an older client let this through')
    fireEvent.change(box, { target: { value: 'shorter' } })
    expect(screen.queryByText('description must be at most 2000 characters')).toBeNull()
  })

  it('puts the focus in the first field of an action just added', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /Then/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }))
    const items = document.querySelectorAll('.automation-action')
    expect(items).toHaveLength(2)
    await waitFor(() => expect(items[1]!.contains(document.activeElement) && document.activeElement !== items[1]).toBe(true))
    expect(['TEXTAREA', 'INPUT', 'SELECT']).toContain(document.activeElement!.tagName)
  })

  it('keeps the draft when the save conflicts and says so, and never changes the active version by saving', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.updateAutomationRule.mockRejectedValue(new ApiError(409, 'version_conflict', 'stale'))
    renderAt('/w/w/automation/r1')
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement
    fireEvent.change(name, { target: { value: 'Escalate faster' } })
    expect(screen.getByText('Unsaved changes')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(await screen.findByText(/Someone else saved first/)).toBeTruthy()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Escalate faster')
    expect(api.updateAutomationRule.mock.calls[0]![1]).toMatchObject({ expectedDraftRevision: 1, name: 'Escalate faster' })
    expect(api.activateAutomationRule).not.toHaveBeenCalled()
  })

  it('shows the server\'s problems on the step they belong to', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.validateAutomationRule.mockResolvedValue({ valid: false, problems: [{ pointer: '/branches/0/actions/0/params', code: 'x', message: 'add a text' }], scope: { projectIds: ['p1'], channelIds: [], disclosureChannelIds: [] }, scopeHash: 'h' })
    api.updateAutomationRule.mockResolvedValue(detail())
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'Validate' }))
    fireEvent.click(await screen.findByRole('tab', { name: /Then/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('Branch 1 · Action 1 — add a text')
  })

  it('asks the approver to confirm the scope before it activates, with the hash it was shown', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.validateAutomationRule.mockResolvedValue({ valid: true, problems: [], scope: { projectIds: ['p1'], channelIds: [], disclosureChannelIds: [] }, scopeHash: 'hash-1' })
    api.activateAutomationRule.mockResolvedValue(detail({ state: 'ACTIVE', activeVersionNo: 1 }))
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'Activate' }))
    expect(await screen.findByText('Confirm what you approve')).toBeTruthy()
    expect(api.activateAutomationRule).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Approve this scope and activate', hidden: true }))
    await waitFor(() => expect(api.activateAutomationRule).toHaveBeenCalledWith('r1', 'hash-1'))
  })
})

describe('editor model', () => {
  it('keeps a leaf valid when its field or operator changes', () => {
    const leaf = retarget({ field: 'priority', operator: 'is', value: 'HIGH' }, { field: 'dueOn' })
    expect(leaf.operator).toBe('before')
    expect(leaf.value).toBeUndefined()
    const none = retarget({ field: 'title', operator: 'equals', value: 'x' }, { operator: 'isEmpty' })
    expect(none.value).toBeUndefined()
    const many = retarget({ field: 'priority', operator: 'is', value: 'HIGH' }, { operator: 'in' })
    expect(many.value).toEqual(['HIGH'])
  })

  it('offers only the variables the trigger can give', () => {
    expect(variablesFor({ kind: 'EVENT', eventKind: 'ticket.updated' })).toContain('event.before.status')
    expect(variablesFor({ kind: 'SCHEDULE', every: { kind: 'DAILY' }, time: '09:00', missed: 'RUN_ONCE' })).not.toContain('ticket.key')
    expect(variablesFor({ kind: 'MANUAL', targetKind: 'TICKET', runnableBy: 'EDITOR', maxTargets: 1, variables: [{ name: 'note', valueType: 'TEXT', required: true }] })).toContain('input.note')
  })

  it('names every variable an event rule offers, a status name before the status id (PFI-258)', () => {
    const offered = variablesFor({ kind: 'EVENT', eventKind: 'ticket.status_changed' }, true)
    expect(offered.filter((name) => variableLabel(name) === null)).toEqual([])
    for (const status of ['ticket.status', 'event.before.status', 'event.after.status']) {
      expect(offered.indexOf(`${status}Name`), status).toBeGreaterThanOrEqual(0)
      expect(offered.indexOf(`${status}Name`)).toBeLessThan(offered.indexOf(status))
    }
  })

  it('offers the search variables only when the rule has a search', () => {
    const trigger = { kind: 'SCHEDULE', every: { kind: 'DAILY' }, time: '09:00', missed: 'RUN_ONCE' } as const
    expect(variablesFor(trigger)).not.toContain('search.count')
    expect(variablesFor(trigger, true)).toEqual(expect.arrayContaining(['search.count', 'search.list', 'search.more']))
  })

  it('knows the Mirror and Matching contexts as multi-ticket contexts, and which actions can work on the parent', () => {
    expect(CONTEXTS).toEqual(expect.arrayContaining(['MIRROR_PLACEMENTS', 'MATCHING']))
    expect(MULTI_CONTEXTS.has('MATCHING')).toBe(true)
    expect(PARENT_TARGET_ACTIONS.has('change_status')).toBe(true)
    expect(PARENT_TARGET_ACTIONS.has('send_channel_message')).toBe(false)
  })

  it('keeps the search of a saved draft', () => {
    const search = { filter: { op: 'all', children: [] }, limit: 5 }
    expect(normalize({ trigger: { kind: 'EVENT', eventKind: 'ticket.updated' }, search }, ['p']).search).toEqual(search)
  })

  it('fills a new rule\'s empty draft', () => {
    expect(normalize({}, ['p']).scope.projectIds).toEqual(['p'])
  })

  it('fills the keys a draft written through the API may leave out, as the server does', () => {
    const draft = normalize({
      trigger: { kind: 'MANUAL', targetKind: 'TICKET', variables: undefined },
      branches: [{ when: null, actions: [{ kind: 'archive' }] }],
    }, ['p'])
    expect(draft.trigger).toEqual({ kind: 'MANUAL', targetKind: 'TICKET', runnableBy: 'EDITOR', variables: [], maxTargets: 1 })
    expect(draft.branches[0]).toEqual({ name: '', when: null, actions: [{ kind: 'archive', params: {} }] })
    expect(variablesFor(draft.trigger)).toEqual(expect.any(Array))
    const schedule = normalize({ trigger: { kind: 'SCHEDULE', every: { kind: 'HOURLY' }, time: '09:00' } }, ['p']).trigger
    expect(schedule).toMatchObject({ every: { kind: 'HOURLY', n: 1 }, missed: 'RUN_ONCE' })
  })
})

describe('summary wording', () => {
  const t = (key: string, vars?: Record<string, string>) => `${key}${vars ? JSON.stringify(vars) : ''}`
  const def = (n: number) => ({ branches: Array.from({ length: n }, () => ({ actions: [{ kind: 'comment', params: {} }] })) }) as unknown as Definition

  it('names a condition\'s field by its label, not its key', () => {
    const text = describeCondition({ field: 'description', operator: 'contains', value: 'deploy now' } as never, t as never)
    expect(text).toContain('"field":"automation.field.description","op":"automation.op.contains","value":"deploy now"')
  })

  it('says "no condition" for a branch without one, never "if always"', () => {
    const text = describeBranch({ actions: [{ kind: 'comment', params: {} }] } as never, 0, def(1), t as never)
    expect(text).toContain('automation.sentence.noCondition')
    expect(text).not.toContain('automation.sentence.if')
    expect(text).not.toContain('always')
  })

  it('shows action parameters as label and value, not JSON', () => {
    const rows = describeParams({ text: 'hello', priority: 'HIGH', empty: '', format: 'markdown' }, t as never)
    expect(rows).toEqual([
      { label: 'automation.param.text', value: 'hello' },
      { label: 'automation.field.priority', value: 'HIGH' },
      { label: 'automation.param.format', value: 'markdown' },
    ])
    const named = (key: string) => ({ 'automation.format.plain': 'Plain text', 'automation.param.format': 'Text format' } as Record<string, string>)[key] ?? key
    expect(describeParams({ format: 'plain' }, named as never)).toEqual([{ label: 'Text format', value: 'Plain text' }])
  })
})

describe('A new rule and its sentence (PR-20)', () => {
  const urgent = { op: 'all', children: [{ field: 'priority', operator: 'is', value: 'URGENT' }] }
  const assign = { kind: 'assign', params: { assigneeId: 'u2' } }

  it('starts blank: no trigger and no action, and says what is missing before it can be activated', async () => {
    const blank = emptyDefinition(['p1'])
    expect(blank.trigger).toEqual({ kind: 'EVENT', eventKind: '' })
    expect(blank.branches).toEqual([{ name: '', actions: [] }])
    expect(missingForActivation(blank)).toBe('trigger')
    expect(missingForActivation({ ...blank, trigger: { kind: 'EVENT', eventKind: 'ticket.created' } })).toBe('actions')
    expect(missingForActivation({ ...blank, trigger: { kind: 'EVENT', eventKind: 'ticket.created' }, branches: [{ name: '', actions: [assign] }] })).toBeNull()
    api.getAutomationRule.mockResolvedValue({ ...detail(), draft: { ...blank } })
    renderAt('/w/w/automation/r1')
    const activate = (await screen.findByRole('button', { name: 'Activate' })) as HTMLButtonElement
    expect(activate.disabled).toBe(true)
    expect(screen.getByText('Choose when the rule runs before you activate it.')).toBeTruthy()
    expect(document.querySelector('.automation-sentence')?.textContent).toBe('Choose when the rule runs, then what it does.')
  })

  it('reads the rule back as a sentence with the values and the actions named', async () => {
    api.getAutomationRule.mockResolvedValue({ ...detail(), draft: { ...detail().draft, branches: [{ name: '', when: urgent, actions: [assign] }] } })
    renderAt('/w/w/automation/r1')
    await screen.findByRole('button', { name: 'Activate' })
    expect(document.querySelector('.automation-sentence')?.textContent).toBe('When status changes, if Priority is Urgent, run: Assign.')
    cleanup()
    localStorage.setItem('penfii.locale', 'ko-KR')
    renderAt('/w/w/automation/r1')
    await screen.findByRole('button', { name: '활성화' })
    expect(document.querySelector('.automation-sentence')?.textContent).toBe('상태가 바뀌면, 우선순위가 긴급이면 담당자 지정을 실행합니다.')
  })

  it('names a chosen status, and says what the trigger filters on', async () => {
    const status = '0b8f2c1e-1111-4222-8333-944455556666'
    const when = { op: 'all', children: [{ field: 'status', operator: 'is', value: status }] }
    api.getProjectBoard.mockResolvedValue({ projectId: 'p1', states: [{ id: status, name: 'In Progress' }], columns: [], canEdit: true, canManageWorkflow: true, workflowVersion: 1 })
    const draft = { ...detail().draft, branches: [{ name: '', when, actions: [assign] }] }
    api.getAutomationRule.mockResolvedValue({ ...detail(), draft })
    renderAt('/w/w/automation/r1')
    await waitFor(() => expect(document.querySelector('.automation-sentence')?.textContent).toBe('When status changes, if Status is In Progress, run: Assign.'))
    cleanup()
    api.getAutomationRule.mockResolvedValue({ ...detail(), draft: { ...draft, trigger: { kind: 'EVENT', eventKind: 'ticket.status_changed', filter: urgent }, branches: [{ name: '', actions: [assign] }] } })
    localStorage.setItem('penfii.locale', 'ko-KR')
    renderAt('/w/w/automation/r1')
    await screen.findByRole('button', { name: '활성화' })
    expect(document.querySelector('.automation-sentence')?.textContent).toBe('상태가 바뀌면, 우선순위가 긴급일 때만 담당자 지정을 실행합니다.')
  })

  it('never shows a placeholder or a bare id for a value without a name', () => {
    const missing = (key: string, vars?: Record<string, string>) => (key.startsWith('automation.value.') ? undefined : `${key}${vars ? JSON.stringify(vars) : ''}`)
    const leaf = { field: 'status', operator: 'is', value: '0b8f2c1e-1111-4222-8333-944455556666' }
    expect(describeCondition(leaf as never, missing as never)).toContain('"value":"automation.sentence.chosen"')
    expect(describeCondition({ field: 'title', operator: 'equals', value: 'x' } as never, missing as never)).toContain('"value":"x"')
    // UI-1-S-12: the catalog says so on the console when it is asked for a key it lacks, so only an option is looked up.
    const asked: string[] = []
    const recorded = (key: string) => { asked.push(key); return key }
    describeCondition(leaf as never, recorded as never)
    describeCondition({ field: 'title', operator: 'equals', value: 'x' } as never, recorded as never)
    describeCondition({ field: 'priority', operator: 'is', value: 'URGENT' } as never, recorded as never)
    expect(asked.filter((key) => key.startsWith('automation.value.'))).toEqual(['automation.value.URGENT'])
  })

  it('puts a variable where the cursor is and goes on behind it', () => {
    function Box() {
      const [text, setText] = useState('Hello , welcome')
      return <VariableText label="Text" value={text} variables={['ticket.key']} multiline onChange={setText} />
    }
    renderWithProviders(<Box />)
    const area = screen.getByLabelText('Text') as HTMLTextAreaElement
    area.focus()
    area.setSelectionRange(6, 6)
    fireEvent.change(screen.getByLabelText('Insert variable'), { target: { value: 'ticket.key' } })
    expect(area.value).toBe('Hello {{ticket.key}}, welcome')
    expect(document.activeElement).toBe(area)
    expect(area.selectionStart).toBe('Hello {{ticket.key}}'.length)
  })

  it('leads back to the project of a project rule', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    renderAt('/w/w/automation/r1')
    const back = await screen.findByRole('link', { name: '← Alpha' })
    expect(back.getAttribute('href')).toBe('/w/w/projects/p1/settings')
  })
})

describe('Preview', () => {
  it('says so when no ticket matches the search (UI-3 A-3)', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.search.mockResolvedValue({ results: [] })
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /Preview/ }))
    fireEvent.change(await screen.findByLabelText(/^Find a ticket|^Search/), { target: { value: 'zz' } })
    expect(await screen.findByText('No ticket matches.')).toBeTruthy()
  })

  it('renders each action as readable text', async () => {
    api.getAutomationRule.mockResolvedValue(detail())
    api.search.mockResolvedValue({ results: [{ id: 't1', title: 'Fix login', kind: 'ticket' }] })
    api.previewAutomationRule.mockResolvedValue({
      ticketKey: 'PFI-1', outcome: 'WOULD_RUN', note: null, branches: [],
      actions: [{ branch: 0, stepNo: 1, kind: 'comment', params: { text: 'Escalated by Ann' }, problem: null }],
    })
    renderAt('/w/w/automation/r1')
    fireEvent.click(await screen.findByRole('tab', { name: /Preview/ }))
    fireEvent.change(await screen.findByLabelText(/Find a ticket/), { target: { value: 'login' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Fix login' }))
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByText('Escalated by Ann')).toBeTruthy()
    expect(screen.queryByText(/\{"text"/)).toBeNull()
  })
})

describe('A rule edited while it changes elsewhere (PFI-253)', () => {
  const comment = (text: string) => ({ ...detail().draft, branches: [{ name: '', actions: [{ kind: 'comment', params: { text } }] }] })
  const theirs = () => ({ ...detail({ draftRevision: 2 }), draft: comment('their text') })

  async function open() {
    api.getAutomationRule.mockResolvedValue(detail())
    const view = renderAt('/w/w/automation/r1')
    const name = (await screen.findByLabelText('Name')) as HTMLInputElement
    const arrives = async (next: object) => {
      api.getAutomationRule.mockResolvedValue(next)
      await act(() => view.client.invalidateQueries({ queryKey: ['automation-rule'] }))
      await act(() => new Promise((done) => setTimeout(done, 20)))
    }
    return { ...view, name, arrives }
  }
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
  const sent = (call: number) => api.updateAutomationRule.mock.calls[call]![1] as { definition: Definition; expectedDraftRevision: number; name?: string; description?: string }
  const action = (definition: Definition) => (definition.branches[0]!.actions[0]!.params as { text: string }).text

  it('follows the latest while nothing was edited', async () => {
    const { name, arrives } = await open()
    await arrives({ ...theirs(), name: 'Renamed elsewhere' })
    expect(name.value).toBe('Renamed elsewhere')
    expect(screen.queryByText('Unsaved changes')).toBeNull()
  })

  it('sends the revision the editing started from and my name, then on the latest keeps their definition', async () => {
    api.updateAutomationRule.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValue(theirs())
    const { name, arrives } = await open()
    fireEvent.change(name, { target: { value: 'Mine' } })
    await arrives(theirs())
    save()
    await waitFor(() => expect(api.updateAutomationRule).toHaveBeenCalledTimes(1))
    expect(sent(0)).toMatchObject({ expectedDraftRevision: 1, name: 'Mine' })
    expect(sent(0).definition).toBeTruthy()
    expect('description' in sent(0)).toBe(false)
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes to the latest' }))
    await screen.findByText(/Check them, then save/)
    expect(name.value).toBe('Mine')
    save()
    await waitFor(() => expect(api.updateAutomationRule).toHaveBeenCalledTimes(2))
    expect(sent(1)).toMatchObject({ expectedDraftRevision: 2, name: 'Mine' })
    expect(action(sent(1).definition)).toBe('their text')
  })

  it('shows the latest when mine is discarded after a conflict, and saves from its revision', async () => {
    api.updateAutomationRule.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale')).mockResolvedValue(theirs())
    const { name, arrives } = await open()
    fireEvent.change(name, { target: { value: 'Mine' } })
    save()
    await arrives(theirs())
    fireEvent.click(await screen.findByRole('button', { name: 'Discard mine and show the latest' }))
    await waitFor(() => expect(name.value).toBe('Escalate'))
    fireEvent.change(name, { target: { value: 'Mine again' } })
    save()
    await waitFor(() => expect(api.updateAutomationRule).toHaveBeenCalledTimes(2))
    expect(sent(1)).toMatchObject({ expectedDraftRevision: 2, name: 'Mine again' })
    expect(action(sent(1).definition)).toBe('their text')
  })

  it('sends neither name nor description when only the definition was edited', async () => {
    api.updateAutomationRule.mockResolvedValue(detail({ draftRevision: 2 }))
    await open()
    fireEvent.click(screen.getByRole('tab', { name: /Settings/ }))
    fireEvent.click(await screen.findByRole('checkbox', { name: /chain/i }))
    save()
    await waitFor(() => expect(api.updateAutomationRule).toHaveBeenCalledTimes(1))
    expect(Object.keys(sent(0)).sort()).toEqual(['definition', 'expectedDraftRevision'])
  })

  it('shows nothing of a rule that may no longer be opened, but the name the person typed', async () => {
    const { name, client } = await open()
    fireEvent.change(name, { target: { value: 'Typed name' } })
    api.getAutomationRule.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    await act(() => client.invalidateQueries({ queryKey: ['automation-rule'] }))
    expect(await screen.findByText('This rule cannot be opened.', { exact: false })).toBeTruthy()
    expect(screen.queryByLabelText('Name')).toBeNull()
    expect([...document.querySelectorAll<HTMLTextAreaElement>('.access-ended textarea')].map((box) => box.value)).toEqual(['Typed name'])
  })
})

