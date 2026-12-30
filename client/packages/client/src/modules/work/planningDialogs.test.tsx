import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Milestone, Sprint, SprintState } from '@penfii/contracts'
import { fixtureBoard } from './testFixtures'

// PFI-323: a dialog of the plan shows its own failure, works on the Sprint as the plan holds it now, sends one request for one
// press, and after a lost answer either finishes with the same key or finds in the plan that it was done.
const api = vi.hoisted(() => {
  const call = () => vi.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(undefined)
  const calls: Record<string, ReturnType<typeof call>> = {}
  return new Proxy(calls, { get: (target, name: string) => (target[name] ??= call()) })
})
vi.mock('../../api', () => ({ api }))

import { PlanningPage } from './PlanningPage'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { queryKeys } from '../../data/queryKeys'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DESKTOP, setViewport } from '../../test/viewport'

const sprint = (id: string, name: string, state: SprintState, version = 1): Sprint => ({ id, projectId: 'p', name, goal: null, state, startsOn: '2026-11-02', endsOn: '2026-11-13', version, startedAt: null, endedAt: null, timeZone: 'Asia/Seoul', estimateUnit: 'NONE' })
const milestone = (id: string, name: string, state: Milestone['state']): Milestone => ({ id, projectId: 'p', name, description: null, targetOn: null, reachedAt: null, state, version: 1 }) as Milestone

/** What the server holds; a test changes it and the page reads it again. */
let plan: { canManage: boolean; sprints: Sprint[]; milestones: Milestone[] }
let preview: { sprintId: string; sprintVersion: number; done: []; canceled: []; unfinished: Array<{ id: string; key: string; title: string; hierarchyKind: 'TASK' }>; targets: Array<{ id: string; name: string; state: string; startsOn: string }>; defaultTargetId: string | null }

const lost = () => new TypeError('Failed to fetch')
const refused = (status: number, code: string) => new ApiError(status, code, code)
const CONFLICT = 'Someone changed it first. The latest version is loaded.'
const LOST = 'No answer came back. You can press again: it will not be done twice.'
const REFUSED = 'You may not do this, or the item is no longer there.'

beforeEach(() => {
  setViewport(DESKTOP)
  localStorage.setItem('penfii.locale', 'en-US')
  plan = { canManage: true, sprints: [sprint('s1', 'First', 'PLANNED'), sprint('s2', 'Second', 'PLANNED')], milestones: [milestone('m1', 'Dropped', 'CANCELED'), milestone('m2', 'Open one', 'OPEN')] }
  preview = { sprintId: 's1', sprintVersion: 2, done: [], canceled: [], unfinished: [{ id: 'u', key: 'PFI-1', title: 'Left', hierarchyKind: 'TASK' }], targets: [{ id: 's2', name: 'Second', state: 'PLANNED', startsOn: '2026-11-16' }], defaultTargetId: 's2' }
  api.sprintCommand.mockReset()
  api.createSprint.mockReset()
  api.createMilestone.mockReset()
  api.deletePlanningItem.mockReset()
  api.getProjectPlanning.mockReset().mockImplementation(async () => structuredClone(plan))
  api.getSprintClosePreview.mockReset().mockImplementation(async () => structuredClone(preview))
  api.planningDeletePreview.mockReset().mockResolvedValue({ version: 1, linkedCount: 0, done: 0, canceled: 0, unfinished: 0 })
  api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getSprintResults.mockResolvedValue({ sprint: sprint('s1', 'First', 'ACTIVE'), baselineCount: 0, baselineRecordedAt: null, results: [] })
  api.getSprintReport.mockResolvedValue({ sprint: { id: 's1' }, availability: { available: false, reason: 'NO_BASELINE' }, provisional: false, generatedAt: '2026-11-01T00:00:00Z', scope: 'VISIBLE_TICKETS', startPlan: null, completed: null, remaining: null, adherence: null, burndown: [], changes: [], tickets: [] })
  api.getSprintArchiveSchedule.mockResolvedValue(null)
  api.getProjectVelocity.mockResolvedValue({ unit: null, generatedAt: '2026-11-01T00:00:00Z', scope: 'VISIBLE_TICKETS', sprints: [] })
})
afterEach(() => {
  cleanup()
  dismissNotice()
})

async function mount() {
  const view = renderWithProviders(<><PlanningPage workspaceId="w" projectId="p" /><NoticeHost /></>, { route: '/w/w/projects/p/planning', path: '/w/:workspaceId/projects/:projectId/planning' })
  await screen.findByRole('tab', { name: 'Sprints' })
  /** Somebody else's change reaches the page. */
  const reread = () => act(async () => {
    await Promise.all([queryKeys.projectPlanning('p'), queryKeys.all.sprintPreview].map((queryKey) => view.client.invalidateQueries({ queryKey })))
    // The query client tells its screens in a task of its own.
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return { reread }
}
const card = (name: string) => screen.getByText(name, { selector: 'article strong' }).closest('article') as HTMLElement
const button = (box: HTMLElement, name: string) => within(box).getByRole('button', { name }) as HTMLButtonElement
async function openDialog(cardName: string, action: string) {
  fireEvent.click(button(card(cardName), action))
  return screen.findByRole('dialog')
}
/** The failure is in the dialog, and the page behind it says nothing. */
async function failsInside(box: HTMLElement, text: string) {
  const alert = await within(box).findByRole('alert')
  expect(alert.textContent).toBe(text)
  // In the row of the buttons, which a phone pins: a text above that row would lie behind it.
  const row = box.querySelector('.dialog-actions')
  if (row) expect(alert.parentElement).toBe(row)
  expect(screen.getAllByText(text)).toHaveLength(1)
}
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
const keyOf = (call: number) => api.sprintCommand.mock.calls[call][3] as string

/** The three commands on a Sprint. */
const COMMANDS = [
  { command: 'start', from: 'PLANNED', to: 'ACTIVE', open: 'Start', press: 'Start', done: "Sprint 'First' has started." },
  { command: 'cancel', from: 'PLANNED', to: 'CANCELED', open: 'Cancel sprint', press: 'Cancel sprint', done: "Sprint 'First' is canceled." },
  { command: 'complete', from: 'ACTIVE', to: 'COMPLETED', open: 'Complete', press: 'Close Sprint', done: "Sprint 'First' is closed." },
] as const

describe.each(COMMANDS)('The dialog to $command a Sprint', ({ command, from, to, open, press, done }) => {
  beforeEach(() => { plan.sprints[0] = sprint('s1', 'First', from, 2) })
  const opened = async () => {
    const box = await openDialog('First', open)
    await within(box).findByRole('button', { name: press })
    return box
  }

  it('shows a refusal in itself, and sends the next press with the version read again', async () => {
    await mount()
    const box = await opened()
    api.sprintCommand.mockImplementationOnce(async () => {
      // Somebody saved the goal meanwhile.
      plan.sprints[0].version = 3
      preview.sprintVersion = 3
      throw refused(409, 'version_conflict')
    }).mockResolvedValue(undefined)
    fireEvent.click(button(box, press))
    await failsInside(box, CONFLICT)
    fireEvent.click(button(box, press))
    // The failure of the first press goes with the second.
    expect(within(box).queryByRole('alert')).toBeNull()
    await closed()
    expect(api.sprintCommand.mock.calls.map((call) => call.slice(0, 3))).toEqual([['s1', command, 2], ['s1', command, 3]])
    expect(keyOf(1)).not.toBe(keyOf(0))
  })

  it('keeps its key after a lost answer', async () => {
    await mount()
    const box = await opened()
    api.sprintCommand.mockRejectedValueOnce(lost()).mockResolvedValue(undefined)
    fireEvent.click(button(box, press))
    await failsInside(box, LOST)
    fireEvent.click(button(box, press))
    await closed()
    expect(api.sprintCommand).toHaveBeenCalledTimes(2)
    expect(api.sprintCommand.mock.calls[1]).toEqual(api.sprintCommand.mock.calls[0])
  })

  it('says that it was done and closes when the plan shows it after a lost answer', async () => {
    await mount()
    const box = await opened()
    api.sprintCommand.mockImplementationOnce(async () => {
      plan.sprints[0] = sprint('s1', 'First', to, 3)
      throw lost()
    })
    fireEvent.click(button(box, press))
    expect(await screen.findByText(done)).toBeTruthy()
    await closed()
    expect(api.sprintCommand).toHaveBeenCalledTimes(1)
  })

  it('also when the plan shows it only later', async () => {
    const { reread } = await mount()
    const box = await opened()
    api.sprintCommand.mockRejectedValueOnce(lost())
    fireEvent.click(button(box, press))
    await failsInside(box, LOST)
    plan.sprints[0] = sprint('s1', 'First', to, 3)
    await reread()
    expect(await screen.findByText(done)).toBeTruthy()
    await closed()
  })

  it('sends one request for a double press', async () => {
    await mount()
    const box = await opened()
    let answer: () => void = () => undefined
    api.sprintCommand.mockReturnValue(new Promise<void>((resolve) => { answer = resolve }))
    const press2 = button(box, press)
    fireEvent.click(press2)
    fireEvent.click(press2)
    await act(async () => { answer() })
    await closed()
    expect(api.sprintCommand).toHaveBeenCalledTimes(1)
  })

  it('says that the right is gone and offers nothing to press again', async () => {
    await mount()
    const box = await opened()
    api.sprintCommand.mockImplementationOnce(async () => {
      plan.canManage = false
      api.getSprintClosePreview.mockRejectedValue(refused(403, 'forbidden'))
      throw refused(403, 'forbidden')
    })
    fireEvent.click(button(box, press))
    await failsInside(box, REFUSED)
    expect(button(box, press).disabled).toBe(true)
    expect(within(box).queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('has nothing to press once somebody else deleted the Sprint or it is over', async () => {
    const { reread } = await mount()
    const box = await opened()
    const was = plan.sprints[0]
    plan.sprints[0] = sprint('s1', 'First', command === 'cancel' ? 'COMPLETED' : 'CANCELED', 3)
    await reread()
    await failsInside(box, 'That is not possible in the current state.')
    expect(button(box, press).disabled).toBe(true)
    plan.sprints = plan.sprints.filter((item) => item.id !== was.id)
    await reread()
    await failsInside(box, 'This sprint is no longer available in the plan.')
    expect(button(box, press).disabled).toBe(true)
    expect(api.sprintCommand).not.toHaveBeenCalled()
  })
})

describe('A dialog whose request is under way', () => {
  it.each([['Complete', 'Close Sprint', 5], ['Delete…', 'Delete', 2]])('keeps the choice that was sent, and then the focus (%s)', async (action, press, choices) => {
    api.planningDeletePreview.mockResolvedValue({ version: 1, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    if (action === 'Complete') plan.sprints[0] = sprint('s1', 'First', 'ACTIVE', 2)
    await mount()
    const box = await openDialog('First', action)
    await within(box).findAllByRole('radio')
    await waitFor(() => expect(button(box, press).disabled).toBe(false))
    let fail: (cause: unknown) => void = () => undefined
    const pending = new Promise<void>((_resolve, reject) => { fail = reject })
    api.sprintCommand.mockReturnValue(pending)
    api.deletePlanningItem.mockReturnValue(pending)
    const off = () => within(box).getAllByRole('radio').map((radio) => radio.matches(':disabled'))
    expect(off()).toEqual(Array(choices).fill(false))
    button(box, press).focus()
    fireEvent.click(button(box, press))
    await waitFor(() => expect(off()).toEqual(Array(choices).fill(true)))
    // A browser takes the focus from what is switched off; jsdom leaves it there.
    button(box, press).blur()
    await act(async () => { fail(lost()) })
    await failsInside(box, LOST)
    expect(off()).toEqual(Array(choices).fill(false))
    expect(document.activeElement).toBe(button(box, press))
  })
})

describe('A dialog that was left while its request was under way', () => {
  async function left(action: string, press: string) {
    await mount()
    const box = await openDialog('First', action)
    await waitFor(() => expect(button(box, press).disabled).toBe(false))
    let fail: (cause: unknown) => void = () => undefined
    let answer: () => void = () => undefined
    const pending = new Promise<void>((resolve, reject) => { answer = resolve; fail = reject })
    api.sprintCommand.mockReturnValue(pending)
    api.deletePlanningItem.mockReturnValue(pending)
    fireEvent.click(button(box, press))
    fireEvent.click(button(box, 'Cancel'))
    await closed()
    return { answer: () => act(async () => { answer() }), fail: (cause: unknown) => act(async () => { fail(cause) }) }
  }

  it.each([['Start', 'Start', 'Start First'], ['Delete…', 'Delete', "Delete 'First'"]])('tells a failure as a notice (%s)', async (action, press, title) => {
    const { fail } = await left(action, press)
    await fail(refused(409, 'version_conflict'))
    expect((await screen.findByText(new RegExp(CONFLICT))).textContent).toContain(title)
  })

  it('does not promise that pressing again is safe, as nothing is there to press', async () => {
    const { fail } = await left('Start', 'Start')
    await fail(lost())
    expect(await screen.findByText(/No answer came back\. Check in the plan whether it was done\./)).toBeTruthy()
  })

  it('does not close the dialog that is open by then', async () => {
    const { answer } = await left('Start', 'Start')
    const other = await openDialog('Second', 'Start')
    await answer()
    expect(screen.getByRole('dialog')).toBe(other)
  })
})

describe('A Sprint that changes under an open dialog', () => {
  it('is said, shown as it is now, and sent with its new version', async () => {
    const { reread } = await mount()
    const box = await openDialog('First', 'Start')
    plan.sprints[0] = { ...sprint('s1', 'First', 'PLANNED', 5), endsOn: '2026-11-20' }
    await reread()
    expect(within(box).getByText('This sprint changed after you opened this window. You see the latest version.')).toBeTruthy()
    expect(within(box).getByText('2026-11-02 – 2026-11-20')).toBeTruthy()
    api.sprintCommand.mockResolvedValue(undefined)
    fireEvent.click(button(box, 'Start'))
    await closed()
    expect(api.sprintCommand.mock.calls[0].slice(0, 3)).toEqual(['s1', 'start', 5])
  })
})

describe('Completing a Sprint', () => {
  beforeEach(() => { plan.sprints[0] = sprint('s1', 'First', 'ACTIVE', 2) })
  const TARGET_GONE = 'The chosen item can no longer take the tickets. Choose again.'

  it('does not go on with a Sprint to carry to that is gone', async () => {
    await mount()
    const box = await openDialog('First', 'Complete')
    expect((await within(box).findByRole('radio', { name: /Second/ }) as HTMLInputElement).checked).toBe(true)
    api.sprintCommand.mockImplementationOnce(async () => {
      preview = { ...preview, targets: [], defaultTargetId: null }
      throw refused(400, 'validation')
    }).mockResolvedValue(undefined)
    fireEvent.click(button(box, 'Close Sprint'))
    expect(await within(box).findByText(TARGET_GONE)).toBeTruthy()
    expect(within(box).queryByRole('radio', { name: /Second/ })).toBeNull()
    // Nothing is chosen in its place.
    expect((within(box).getByRole('radio', { name: 'Backlog' }) as HTMLInputElement).checked).toBe(false)
    expect(button(box, 'Close Sprint').disabled).toBe(true)
    fireEvent.click(within(box).getByRole('radio', { name: 'Backlog' }))
    expect(within(box).queryByText(TARGET_GONE)).toBeNull()
    fireEvent.click(button(box, 'Close Sprint'))
    await closed()
    expect(api.sprintCommand.mock.calls[1][4]).toBeNull()
  })

  it('keeps the Sprint it offered first when another one becomes the next', async () => {
    const { reread } = await mount()
    const box = await openDialog('First', 'Complete')
    await within(box).findByRole('radio', { name: /Second/ })
    preview = { ...preview, targets: [{ id: 's0', name: 'Earlier', state: 'PLANNED', startsOn: '2026-11-14' }, ...preview.targets], defaultTargetId: 's0' }
    await reread()
    expect((within(box).getByRole('radio', { name: 'Earlier (next Sprint)' }) as HTMLInputElement).checked).toBe(false)
    expect((within(box).getByRole('radio', { name: 'Second' }) as HTMLInputElement).checked).toBe(true)
  })

  it('closes without a question about what was typed when the plan shows that it was done', async () => {
    await mount()
    const box = await openDialog('First', 'Complete')
    fireEvent.click(await within(box).findByRole('radio', { name: 'Archive at a chosen date and time' }))
    const when = within(box).getByLabelText(/Archive time/)
    fireEvent.focus(when)
    fireEvent.change(when, { target: { value: '2099-03-04T09:30' } })
    api.sprintCommand.mockImplementationOnce(async () => {
      plan.sprints[0] = sprint('s1', 'First', 'COMPLETED', 3)
      throw lost()
    })
    fireEvent.click(button(box, 'Close Sprint'))
    await screen.findByText("Sprint 'First' is closed.")
    await closed()
    expect(screen.queryByText('Leave without saving?')).toBeNull()
  })

  it('says that the first choice may have counted when another one is on the screen', async () => {
    await mount()
    const box = await openDialog('First', 'Complete')
    await within(box).findByRole('radio', { name: /Second/ })
    api.sprintCommand.mockRejectedValueOnce(lost()).mockImplementationOnce(async () => {
      plan.sprints[0] = sprint('s1', 'First', 'COMPLETED', 3)
      throw refused(409, 'version_conflict')
    })
    fireEvent.click(button(box, 'Close Sprint'))
    await failsInside(box, LOST)
    fireEvent.click(within(box).getByRole('radio', { name: 'Backlog' }))
    fireEvent.click(button(box, 'Close Sprint'))
    expect(await screen.findByText("Sprint 'First' is closed, perhaps with your first choice and not the one you see now. The Sprint report shows where the tickets went.")).toBeTruthy()
    await closed()
  })

  it('has a new key for another choice', async () => {
    await mount()
    const box = await openDialog('First', 'Complete')
    await within(box).findByRole('radio', { name: /Second/ })
    api.sprintCommand.mockRejectedValueOnce(lost()).mockResolvedValue(undefined)
    fireEvent.click(button(box, 'Close Sprint'))
    await failsInside(box, LOST)
    fireEvent.click(within(box).getByRole('radio', { name: 'Backlog' }))
    fireEvent.click(button(box, 'Close Sprint'))
    await closed()
    expect(keyOf(1)).not.toBe(keyOf(0))
  })

  it('offers no retry for a preview the person may not read, and one for a preview that failed', async () => {
    await mount()
    api.getSprintClosePreview.mockRejectedValueOnce(refused(500, 'internal'))
    let box = await openDialog('First', 'Complete')
    // Nothing was being saved: the sentence is that of a read.
    expect((await within(box).findByRole('alert')).textContent).toContain('Could not load the latest values. Please try again.')
    fireEvent.click(await within(box).findByRole('button', { name: 'Try again' }))
    await within(box).findByRole('radio', { name: 'Backlog' })
    fireEvent.click(button(box, 'Go back'))
    await closed()
    api.getSprintClosePreview.mockRejectedValue(refused(403, 'forbidden'))
    box = await openDialog('First', 'Complete')
    await failsInside(box, REFUSED)
    expect(within(box).queryByRole('button', { name: 'Try again' })).toBeNull()
  })
})

/** The two create dialogs. `add`: what the server makes of the request. */
const CREATES = [
  {
    kind: 'Sprint', call: 'createSprint', open: 'Create a Sprint', field: 'Sprint name', tab: 'Sprints',
    add: (body: Partial<Sprint>) => { plan.sprints.push({ ...sprint('new', 'New one', 'PLANNED'), startsOn: body.startsOn!, endsOn: body.endsOn! }) },
  },
  {
    kind: 'Milestone', call: 'createMilestone', open: 'Create a Milestone', field: 'Milestone name', tab: 'Milestones',
    add: () => { plan.milestones.push(milestone('new', 'New one', 'OPEN')) },
  },
]

describe.each(CREATES)('The dialog to create a $kind', ({ call, open, field, tab, add }) => {
  const keyAt = (index: number) => api[call].mock.calls[index][2]
  async function filled() {
    const view = await mount()
    fireEvent.click(screen.getByRole('tab', { name: tab }))
    fireEvent.click(await screen.findByRole('button', { name: open }))
    const box = await screen.findByRole('dialog')
    const name = within(box).getByRole('textbox', { name: field })
    fireEvent.focus(name)
    fireEvent.change(name, { target: { value: 'New one' } })
    return { ...view, box, name, submit: () => fireEvent.submit(box.querySelector('form')!) }
  }

  it('shows its failure in itself, and keeps the key for the same content', async () => {
    const { box, submit } = await filled()
    api[call].mockRejectedValueOnce(lost()).mockResolvedValue(undefined)
    submit()
    await failsInside(box, LOST)
    submit()
    await closed()
    expect(api[call]).toHaveBeenCalledTimes(2)
    expect(api[call].mock.calls[1]).toEqual(api[call].mock.calls[0])
  })

  it('says that it was made and closes when the plan shows it after a lost answer', async () => {
    const { submit } = await filled()
    api[call].mockImplementationOnce(async (_project, body) => {
      add(body as Partial<Sprint>)
      throw lost()
    })
    submit()
    expect(await screen.findByText("Created 'New one'.")).toBeTruthy()
    await closed()
    expect(screen.queryByText('Leave without saving?')).toBeNull()
    expect(api[call]).toHaveBeenCalledTimes(1)
  })

  it('stays with what was written after the lost answer', async () => {
    const { reread, box, name, submit } = await filled()
    let sent: Partial<Sprint> = {}
    api[call].mockImplementationOnce(async (_project, body) => {
      sent = body as Partial<Sprint>
      throw lost()
    })
    submit()
    await failsInside(box, LOST)
    fireEvent.change(name, { target: { value: 'Another name' } })
    add(sent)
    await reread()
    expect(screen.getByRole('dialog')).toBe(box)
    expect(screen.queryByText("Created 'New one'.")).toBeNull()
  })

  it('promises nothing for a form that was changed, and names what was made before', async () => {
    const { reread, box, name, submit } = await filled()
    let first: Partial<Sprint> = {}
    api[call].mockImplementationOnce(async (_project, body) => {
      first = body as Partial<Sprint>
      throw lost()
    }).mockResolvedValue(undefined)
    submit()
    await failsInside(box, LOST)
    fireEvent.change(name, { target: { value: 'Another name' } })
    await failsInside(box, "No answer came back. 'New one', sent before, may have been made. You changed the form since, so pressing now makes a new one.")
    add(first)
    await reread()
    await failsInside(box, "'New one', sent before, was made. Pressing now makes another one.")
    submit()
    await closed()
    expect(keyAt(1)).not.toBe(keyAt(0))
  })

  it('takes the first key again when the form is as it was sent first', async () => {
    const { box, name, submit } = await filled()
    api[call].mockRejectedValueOnce(lost()).mockRejectedValueOnce(lost()).mockResolvedValue(undefined)
    submit()
    await failsInside(box, LOST)
    fireEvent.change(name, { target: { value: 'Another name' } })
    submit()
    await waitFor(() => expect(api[call]).toHaveBeenCalledTimes(2))
    await failsInside(box, LOST)
    fireEvent.change(name, { target: { value: 'New one' } })
    await failsInside(box, LOST)
    submit()
    await closed()
    expect([keyAt(1) === keyAt(0), keyAt(2) === keyAt(0)]).toEqual([false, true])
  })

  it("does not take somebody else's item with another text for its own", async () => {
    const { reread, box, submit } = await filled()
    let sent: Partial<Sprint> = {}
    api[call].mockImplementationOnce(async (_project, body) => {
      sent = body as Partial<Sprint>
      throw lost()
    })
    submit()
    await failsInside(box, LOST)
    add(sent)
    Object.assign(plan.sprints.at(-1)!, { goal: 'Theirs' })
    Object.assign(plan.milestones.at(-1)!, { description: 'Theirs' })
    await reread()
    expect(screen.getByRole('dialog')).toBe(box)
  })

  it('sends nothing more once the right is refused', async () => {
    const { box, submit } = await filled()
    api[call].mockRejectedValue(refused(403, 'forbidden'))
    submit()
    await failsInside(box, REFUSED)
    submit()
    await act(async () => undefined)
    expect(api[call]).toHaveBeenCalledTimes(1)
  })
})

describe.each([
  { kind: 'Sprint', name: 'First', tab: 'Sprints', drop: () => { plan.sprints = plan.sprints.slice(1) }, gone: 'This sprint is no longer available in the plan.' },
  { kind: 'Milestone', name: 'Dropped', tab: 'Milestones', drop: () => { plan.milestones = plan.milestones.slice(1) }, gone: 'This milestone is no longer available in the plan.' },
])('The dialog to delete a $kind', ({ name, tab, drop, gone }) => {
  async function opened() {
    const view = await mount()
    fireEvent.click(screen.getByRole('tab', { name: tab }))
    await screen.findByText(name, { selector: 'article strong' })
    const box = await openDialog(name, 'Delete…')
    await within(box).findByText('0 linked tickets')
    return { ...view, box }
  }

  it('shows its failure in itself and can be pressed again', async () => {
    const { box } = await opened()
    api.deletePlanningItem.mockRejectedValueOnce(lost()).mockResolvedValue(undefined)
    fireEvent.click(button(box, 'Delete'))
    await failsInside(box, LOST)
    fireEvent.click(button(box, 'Delete'))
    expect(await screen.findByText(`Deleted '${name}'.`)).toBeTruthy()
    await closed()
  })

  it('says that it was deleted and closes when it is gone from the plan after a lost answer', async () => {
    const { box } = await opened()
    api.deletePlanningItem.mockImplementationOnce(async () => {
      drop()
      throw lost()
    })
    fireEvent.click(button(box, 'Delete'))
    expect(await screen.findByText(`Deleted '${name}'.`)).toBeTruthy()
    await closed()
    expect(api.deletePlanningItem).toHaveBeenCalledTimes(1)
  })

  it('says that it was deleted when the next press finds nothing and the plan could not be read', async () => {
    const { box } = await opened()
    api.deletePlanningItem.mockImplementationOnce(async () => {
      api.getProjectPlanning.mockRejectedValue(lost())
      throw lost()
    }).mockImplementationOnce(async () => {
      api.planningDeletePreview.mockRejectedValue(refused(404, 'not_found'))
      throw refused(404, 'not_found')
    })
    fireEvent.click(button(box, 'Delete'))
    await failsInside(box, LOST)
    fireEvent.click(button(box, 'Delete'))
    expect(await screen.findByText(`Deleted '${name}'.`)).toBeTruthy()
    await closed()
  })

  it('can be left while the plan is read after it', async () => {
    const { box } = await opened()
    let read: () => void = () => undefined
    api.deletePlanningItem.mockImplementationOnce(async () => {
      drop()
      api.getProjectPlanning.mockImplementation(() => new Promise((resolve) => { read = () => resolve(structuredClone(plan)) }))
    })
    fireEvent.click(button(box, 'Delete'))
    await waitFor(() => expect(api.getProjectPlanning).toHaveBeenCalledTimes(2))
    fireEvent.click(button(box, 'Cancel'))
    await closed()
    await act(async () => { read() })
    expect(await screen.findByText(`Deleted '${name}'.`)).toBeTruthy()
  })

  it('has nothing to press when somebody else deleted it, or when the right is refused', async () => {
    const { box, reread } = await opened()
    api.deletePlanningItem.mockRejectedValueOnce(refused(403, 'forbidden'))
    fireEvent.click(button(box, 'Delete'))
    await failsInside(box, REFUSED)
    expect(button(box, 'Delete').disabled).toBe(true)
    drop()
    await reread()
    await failsInside(box, gone)
    expect(button(box, 'Delete').disabled).toBe(true)
  })
})

describe('Deleting a Sprint with Tickets', () => {
  it('says that they may have gone where they were sent first', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 1, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    const { reread } = await mount()
    const box = await openDialog('First', 'Delete…')
    await within(box).findByText('2 linked tickets')
    api.deletePlanningItem.mockRejectedValueOnce(lost())
    fireEvent.click(button(box, 'Delete'))
    await failsInside(box, LOST)
    fireEvent.click(within(box).getByRole('radio', { name: 'Move to another item' }))
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 's2' } })
    plan.sprints = plan.sprints.slice(1)
    await reread()
    expect(await screen.findByText("Deleted 'First'. Its tickets may have gone where you chose first, not where you chose now.")).toBeTruthy()
    await closed()
  })

  it('does not send them elsewhere when the Sprint chosen for them is gone', async () => {
    api.planningDeletePreview.mockResolvedValue({ version: 1, linkedCount: 2, done: 0, canceled: 0, unfinished: 2 })
    const { reread } = await mount()
    const box = await openDialog('First', 'Delete…')
    fireEvent.click(await within(box).findByRole('radio', { name: 'Move to another item' }))
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 's2' } })
    expect(button(box, 'Delete').disabled).toBe(false)
    plan.sprints = plan.sprints.slice(0, 1)
    await reread()
    await failsInside(box, 'The chosen item can no longer take the tickets. Choose again.')
    expect(button(box, 'Delete').disabled).toBe(true)
    fireEvent.click(within(box).getByRole('radio', { name: 'Move to the backlog' }))
    expect(button(box, 'Delete').disabled).toBe(false)
  })
})

/** Nothing was being saved: the sentence is that of a read. */
describe('A read of the plan that fails', () => {
  const NOT_READ = 'Could not load the latest values. Please try again.'
  it('is said as such on the page, and Try again shows the plan', async () => {
    api.getProjectPlanning.mockRejectedValue(lost())
    renderWithProviders(<PlanningPage workspaceId="w" projectId="p" />, { route: '/w/w/projects/p/planning', path: '/w/:workspaceId/projects/:projectId/planning' })
    expect((await screen.findByRole('alert')).textContent).toContain(NOT_READ)
    api.getProjectPlanning.mockImplementation(async () => structuredClone(plan))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('tab', { name: 'Sprints' })
  })

  it('is said as such for the Tickets of an ended Sprint', async () => {
    plan.sprints = [sprint('s1', 'Over', 'COMPLETED')]
    api.getSprintResults.mockRejectedValue(lost())
    await mount()
    fireEvent.click(button(card('Over'), 'Show report'))
    expect((await within(card('Over')).findByText(NOT_READ)).closest('[role="alert"]')).toBeTruthy()
  })
})

describe('The link to the Board', () => {
  it('stands on a Sprint that is planned or running, not on one that ended', async () => {
    plan.sprints = [sprint('s1', 'Planned', 'PLANNED'), sprint('s2', 'Running', 'ACTIVE'), sprint('s3', 'Completed one', 'COMPLETED'), sprint('s4', 'Canceled one', 'CANCELED')]
    await mount()
    const linked = plan.sprints.filter((item) => within(card(item.name)).queryByRole('link', { name: 'Open on the board' })).map((item) => item.name)
    expect(linked).toEqual(['Planned', 'Running'])
  })
})
