import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { fixtureBoard } from './testFixtures'

// Calls this test does not care about answer nothing, so a panel that asks for them stays empty.
const api = vi.hoisted(() => {
  const calls: Record<string, ReturnType<typeof vi.fn>> = {}
  return new Proxy(calls, { get: (target, name: string) => (target[name] ??= vi.fn().mockResolvedValue(undefined)) })
})
vi.mock('../../api', () => ({ api }))

import { PlanningPage } from './PlanningPage'
import { Work } from './Work'
import { DetailPanelHost } from './testHost'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, setViewport } from '../../test/viewport'
import { defaultDefinition, emptyFilter } from './viewModel'

const sprint = (id: string, name: string, state: string) => ({ id, projectId: 'p', name, goal: null, state, startsOn: '2026-11-02', endsOn: '2026-11-13', version: 1, startedAt: null, endedAt: null, timeZone: null, estimateUnit: null })
const milestone = (id: string, name: string, state: string) => ({ id, projectId: 'p', name, description: null, targetOn: null, reachedAt: null, state, version: 1 })

function plan(canManage = true) {
  return {
    canManage,
    sprints: [sprint('s1', 'Done Sprint', 'COMPLETED'), sprint('s2', 'Running Sprint', 'ACTIVE'), sprint('s3', 'Next Sprint', 'PLANNED'), sprint('s4', 'Later Sprint', 'PLANNED')],
    milestones: [milestone('m1', 'Open Milestone', 'OPEN'), milestone('m2', 'Dropped Milestone', 'CANCELED'), milestone('m3', 'Reached Milestone', 'REACHED'), milestone('m4', 'Other Open', 'OPEN')],
  }
}

function mount() {
  return renderWithProviders(<><PlanningPage workspaceId="w" projectId="p" /><NoticeHost /></>, { route: '/w/w/projects/p/planning', path: '/w/:workspaceId/projects/:projectId/planning' })
}

const card = (name: string) => screen.getByText(name, { selector: 'strong' }).closest('article') as HTMLElement
const dialog = () => screen.findByRole('dialog')

beforeEach(() => {
  setViewport(DESKTOP)
  localStorage.setItem('penfii.locale', 'en-US')
  api.getProjectPlanning.mockResolvedValue(plan())
  api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
  api.getFavorites.mockResolvedValue([])
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getSprintResults.mockResolvedValue({ sprint: sprint('s2', 'Running Sprint', 'ACTIVE'), baselineCount: 0, baselineRecordedAt: null, results: [] })
  api.getSprintReport.mockResolvedValue({ sprint: { id: 's2' }, availability: { available: false, reason: 'NOT_STARTED' }, provisional: false, generatedAt: '2026-11-01T00:00:00Z', scope: 'VISIBLE_TICKETS', startPlan: null, completed: null, remaining: null, adherence: null, burndown: [], changes: [], tickets: [] })
  api.getLater.mockResolvedValue([])
  api.getSprintArchiveSchedule.mockResolvedValue(null)
  api.getProjectVelocity.mockResolvedValue({ unit: null, generatedAt: '2026-11-01T00:00:00Z', scope: 'VISIBLE_TICKETS', sprints: [] })
})
afterEach(() => {
  cleanup()
  dismissNotice()
})

describe('Deleting a Sprint', () => {
  it('disables Delete for an active and a completed Sprint and says why; a planned one can be deleted', async () => {
    mount()
    await screen.findByText('Next Sprint')
    const active = card('Running Sprint')
    expect((within(active).getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(active).getByText('Complete or cancel this sprint first.')).toBeTruthy()
    const done = card('Done Sprint')
    expect((within(done).getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(done).getByText('A completed sprint cannot be deleted.')).toBeTruthy()
    expect((within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('offers no Delete to someone who cannot manage the plan', async () => {
    api.getProjectPlanning.mockResolvedValue(plan(false))
    mount()
    await screen.findByText('Next Sprint')
    expect(screen.queryByRole('button', { name: 'Delete…' })).toBeNull()
  })

  it('shows the counts of the preview and that tickets are kept, and deletes an unused Sprint with the previewed version and count', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 7, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 })
    api.deletePlanningItem.mockResolvedValue(undefined)
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    expect(await within(box).findByText('0 linked tickets')).toBeTruthy()
    expect(within(box).getByText('This item cannot be restored. Tickets and their statuses are kept.')).toBeTruthy()
    // Nothing to move: no disposition choice, no breakdown.
    expect(within(box).queryByText('Linked tickets')).toBeNull()
    expect(within(box).queryByText(/Done 0/)).toBeNull()
    expect(api.planningDeletePreview).toHaveBeenCalledWith('sprints', 's3')
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledWith('sprints', 's3', { expectedVersion: 7, expectedLinkedCount: 0 }))
    expect(await screen.findByText('Deleted \'Next Sprint\'.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('names how many linked tickets are done, canceled and unfinished, and moves them to the backlog by default', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 5, done: 2, canceled: 1, unfinished: 2 })
    api.deletePlanningItem.mockResolvedValue(undefined)
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    expect(await within(box).findByText('5 linked tickets')).toBeTruthy()
    expect(within(box).getByText('Done 2 · Canceled 1 · Unfinished 2')).toBeTruthy()
    expect((within(box).getByRole('radio', { name: 'Move to the backlog' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledWith('sprints', 's3', { expectedVersion: 3, expectedLinkedCount: 5 }))
  })

  it('says the unfinished tickets go to the backlog when there is no other open Sprint, and not when there is one', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    api.getProjectPlanning.mockResolvedValue({ ...plan(), sprints: [sprint('s1', 'Done Sprint', 'COMPLETED'), sprint('s3', 'Next Sprint', 'PLANNED')] })
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const alone = await dialog()
    expect(await within(alone).findByText('There is no other open sprint, so this sprint\'s unfinished tickets move to the backlog.')).toBeTruthy()
    expect(within(alone).queryByRole('radio')).toBeNull()
    fireEvent.click(within(alone).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('does not say it for a Sprint without tickets, or when another open Sprint can take them', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 })
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const empty = await dialog()
    await within(empty).findByText('0 linked tickets')
    expect(within(empty).queryByText(/move to the backlog/)).toBeNull()
    fireEvent.click(within(empty).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const other = await dialog()
    await within(other).findByText('2 linked tickets')
    expect(within(other).queryByText(/no other open sprint/)).toBeNull()
    expect(within(other).getByRole('radio', { name: 'Move to the backlog' })).toBeTruthy()
  })

  it('moves the tickets to another planned or active Sprint when asked, only after one is chosen, and warns about an active target', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    api.deletePlanningItem.mockResolvedValue(undefined)
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('2 linked tickets')
    fireEvent.click(within(box).getByRole('radio', { name: 'Move to another item' }))
    const confirm = within(box).getByRole('button', { name: 'Delete' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    const choices = within(within(box).getByRole('combobox')).getAllByRole('option').map((option) => option.textContent)
    // Not itself, not a completed Sprint.
    expect(choices).toEqual(['Choose where to move tickets', 'Running Sprint', 'Later Sprint'])
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 's2' } })
    expect(within(box).getByText('This adds work to an active sprint.')).toBeTruthy()
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledWith('sprints', 's3', { expectedVersion: 3, expectedLinkedCount: 2, reassignTo: 's2' }))
  })

  it('cannot confirm while the preview is loading, and offers a retry when it cannot be read', async () => {
    api.planningDeletePreview.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom')).mockResolvedValue({ version: 1, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 })
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    expect((within(box).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true)
    // Nothing was being saved: the sentence is that of a read.
    expect((await within(box).findByRole('alert')).textContent).toContain('Could not load the latest values. Please try again.')
    expect((within(box).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(box).getByRole('button', { name: 'Try again' }))
    expect(await within(box).findByText('0 linked tickets')).toBeTruthy()
    expect((within(box).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(false)
    expect(api.deletePlanningItem).not.toHaveBeenCalled()
  })

  it('asks again when the Sprint changed meanwhile: a conflict reads the preview again, shows the new count and keeps the dialog open', async () => {
    api.planningDeletePreview.mockResolvedValueOnce({ version: 3, linkedCount: 1, done: 0, canceled: 0, unfinished: 1 }).mockResolvedValue({ version: 4, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    api.deletePlanningItem.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'changed')).mockResolvedValue(undefined)
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('1 linked tickets')
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    expect(await within(box).findByText('2 linked tickets')).toBeTruthy()
    expect(within(box).getByText('The plan changed. Review the current details.')).toBeTruthy()
    expect(api.deletePlanningItem).toHaveBeenCalledTimes(1)
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenLastCalledWith('sprints', 's3', { expectedVersion: 4, expectedLinkedCount: 2 }))
  })

  it('says the plan changed and closes when the Sprint is gone (404 on delete and on the new preview)', async () => {
    api.planningDeletePreview.mockResolvedValueOnce({ version: 3, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 }).mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    api.deletePlanningItem.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('0 linked tickets')
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('The plan changed. Review the current details.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('closes with the plan-changed notice when the Sprint started meanwhile (invalid_sprint_state on the delete and on the new preview)', async () => {
    const refused = new ApiError(409, 'invalid_sprint_state', 'this Sprint is ACTIVE')
    api.planningDeletePreview.mockResolvedValueOnce({ version: 3, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 }).mockRejectedValue(refused)
    api.deletePlanningItem.mockRejectedValue(refused)
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('0 linked tickets')
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('The plan changed. Review the current details.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deletePlanningItem).toHaveBeenCalledTimes(1)
  })

  it('keeps the dialog open and the button usable again after a failure that is not a changed plan', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 })
    api.deletePlanningItem.mockRejectedValueOnce(new ApiError(500, 'internal', 'boom')).mockResolvedValue(undefined)
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('0 linked tickets')
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledTimes(1))
    await waitFor(() => expect((within(box).getByRole('button', { name: 'Delete' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText('The plan changed. Review the current details.')).toBeNull()
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledTimes(2))
  })

  it('does not delete when Cancel is pressed', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 3, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 })
    mount()
    await screen.findByText('Next Sprint')
    fireEvent.click(within(card('Next Sprint')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('0 linked tickets')
    fireEvent.click(within(box).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deletePlanningItem).not.toHaveBeenCalled()
  })
})

describe('Deleting a Milestone', () => {
  async function openMilestones() {
    mount()
    fireEvent.click(await screen.findByRole('tab', { name: 'Milestones' }))
    await screen.findByText('Dropped Milestone')
  }

  it('is offered only for a canceled Milestone; the others say to cancel it first', async () => {
    await openMilestones()
    expect((within(card('Dropped Milestone')).getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(false)
    // A reached Milestone has no Cancel button until it is reopened (PFI-258).
    for (const [name, hint] of [['Open Milestone', 'Cancel this milestone first.'], ['Reached Milestone', 'Reopen this milestone, then cancel it.']] as const) {
      expect((within(card(name)).getByRole('button', { name: 'Delete…' }) as HTMLButtonElement).disabled).toBe(true)
      expect(within(card(name)).getByText(hint)).toBeTruthy()
    }
  })

  it('shows the linked count without a done/canceled breakdown and unlinks by default', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 2, linkedCount: 4, done: 1, canceled: 1, unfinished: 2 })
    api.deletePlanningItem.mockResolvedValue(undefined)
    await openMilestones()
    fireEvent.click(within(card('Dropped Milestone')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    expect(await within(box).findByText('4 linked tickets')).toBeTruthy()
    expect(within(box).queryByText(/Done 1/)).toBeNull()
    expect(api.planningDeletePreview).toHaveBeenCalledWith('milestones', 'm2')
    expect((within(box).getByRole('radio', { name: 'Remove the links' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledWith('milestones', 'm2', { expectedVersion: 2, expectedLinkedCount: 4 }))
    expect(await screen.findByText('Deleted \'Dropped Milestone\'.')).toBeTruthy()
  })

  it('offers only open Milestones as the place to move the tickets to', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 2, linkedCount: 1, done: 0, canceled: 0, unfinished: 1 })
    api.deletePlanningItem.mockResolvedValue(undefined)
    await openMilestones()
    fireEvent.click(within(card('Dropped Milestone')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('1 linked tickets')
    fireEvent.click(within(box).getByRole('radio', { name: 'Move to another item' }))
    const choices = within(within(box).getByRole('combobox')).getAllByRole('option').map((option) => option.textContent)
    expect(choices).toEqual(['Choose where to move tickets', 'Open Milestone', 'Other Open'])
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 'm4' } })
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deletePlanningItem).toHaveBeenCalledWith('milestones', 'm2', { expectedVersion: 2, expectedLinkedCount: 1, reassignTo: 'm4' }))
  })

  it('says the plan changed and closes when the preview of a deleted Milestone is 404', async () => {
    api.planningDeletePreview.mockResolvedValueOnce({ version: 2, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 }).mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    api.deletePlanningItem.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    await openMilestones()
    fireEvent.click(within(card('Dropped Milestone')).getByRole('button', { name: 'Delete…' }))
    const box = await dialog()
    await within(box).findByText('0 linked tickets')
    fireEvent.click(within(box).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('The plan changed. Review the current details.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('A link to a Sprint or Milestone that was deleted', () => {
  function mountWork(search: string) {
    return renderWithProviders(
      <><Work target={{ kind: 'PROJECT', workspaceId: 'w', projectId: 'p' }} /><DetailPanelHost /><NoticeHost /></>,
      { route: `/w/w/projects/p/work${search}`, path: '/w/:workspaceId/projects/:projectId/work' },
    )
  }
  beforeEach(() => {
    api.getProjectWorkflow.mockResolvedValue({ projectId: 'p', version: 4, mode: 'FLEXIBLE', canManage: true, draft: null, states: [], transitions: [] })
    api.getProjectViews.mockResolvedValue([])
    api.getProjectLabels.mockResolvedValue([])
    api.getProjectMembers.mockResolvedValue([])
    api.getProjectTicketTypes.mockResolvedValue([])
    api.listLabelGroups.mockResolvedValue([])
    api.me.mockResolvedValue({ id: 'u1', displayName: 'John Park' })
  })

  it('says the Sprint is no longer in the plan, instead of an empty board, and links back to the plan', async () => {
    mountWork('?sprint=gone')
    expect(await screen.findByText('This sprint is no longer available in the plan.')).toBeTruthy()
    const back = screen.getByRole('link', { name: 'View planning' })
    expect(back.getAttribute('href')).toBe('/w/w/projects/p/planning')
  })

  it('says the Milestone is no longer in the plan', async () => {
    mountWork('?milestone=gone')
    expect(await screen.findByText('This milestone is no longer available in the plan.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'View planning' })).toBeTruthy()
  })

  it('shows the board when the Sprint of the link still exists', async () => {
    mountWork('?sprint=s3')
    await waitFor(() => expect(api.getProjectBoard).toHaveBeenCalled())
    expect(screen.queryByText('This sprint is no longer available in the plan.')).toBeNull()
  })

  it('tells once that a saved View lost a deleted Sprint or Milestone from its filters, and not again on the next visit', async () => {
    const view = { id: 'v1', projectId: 'p', targetKind: 'PROJECT', teamId: null, name: 'Sprint work', layout: 'BOARD', scope: 'PERSONAL', ownerId: 'u1', definition: { ...defaultDefinition(), filter: emptyFilter() }, version: 3, canEdit: true, createdAt: '2026-10-19T00:00:00Z', updatedAt: '2026-10-19T00:00:00Z', missingPlanningIds: ['s-gone'] }
    api.getProjectViews.mockResolvedValue([view])
    const first = mountWork('?v=v1')
    expect(await screen.findByText('A deleted sprint or milestone was removed from this view’s filters.')).toBeTruthy()
    first.unmount()
    dismissNotice()
    mountWork('?v=v1')
    await waitFor(() => expect(api.getProjectBoard).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('A deleted sprint or milestone was removed from this view’s filters.')).toBeNull()
  })
})
