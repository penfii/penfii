import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useTicketPanel } from './panelParam'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GanttItem, ProjectSchedule } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getProjectSchedule: vi.fn(), getProjectCalendar: vi.fn(), getProjectPlanning: vi.fn(), updateTicket: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TimelinePage } from './Timeline'
import { renderWithProviders } from '../../test/renderWithProviders'

const item = (id: string, schedule: GanttItem['schedule'], partial: Partial<GanttItem> = {}): GanttItem => ({
  ticket: { id, key: `PFI-${id}`, title: `Task ${id}`, hierarchyKind: 'TASK' },
  parentId: null, channelId: null, statusCategory: 'NOT_STARTED', assigneeName: null, revisionNo: 3, schedule, ...partial,
})
const plan = (start: string, end: string, minutes: number) => ({ plannedStartAt: start, durationMinutes: minutes, isScheduleMilestone: false, plannedEndAt: end })

const schedule = (partial: Partial<ProjectSchedule> = {}): ProjectSchedule => ({
  calendar: { version: 1, timeZone: 'Asia/Seoul' },
  canEdit: true,
  items: [
    item('1', plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540)),
    item('2', plan('2026-11-03T00:00:00Z', '2026-11-03T09:00:00Z', 540)),
    item('3', null),
  ],
  edges: [{ id: 'e1', predecessorId: '1', successorId: '2', waived: false, predecessorCategory: 'NOT_STARTED' }],
  nextCursor: null,
  ...partial,
})

function ClosePanel() {
  const { close, selectedId } = useTicketPanel()
  return selectedId ? <button type="button" onClick={close}>close panel</button> : null
}

function mount(search = '') {
  return renderWithProviders(<><TimelinePage workspaceId="w" projectId="p" /><ClosePanel /></>, { route: `/w/w/projects/p/timeline${search}`, path: '/w/:workspaceId/projects/:projectId/timeline' })
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.getProjectSchedule.mockResolvedValue(schedule())
  api.getProjectCalendar.mockResolvedValue({ calendar: null, suggestion: null, canManage: true })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
})
afterEach(cleanup)

const many = (count: number, unplannedFrom = count) =>
  schedule({
    items: Array.from({ length: count }, (_, at) => item(String(at + 1), at < unplannedFrom ? plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540) : null)),
    edges: [
      { id: 'near', predecessorId: '1', successorId: '2', waived: false, predecessorCategory: 'NOT_STARTED' },
      { id: 'far', predecessorId: '2', successorId: String(count), waived: false, predecessorCategory: 'NOT_STARTED' },
    ],
  })
const labels = () => within(screen.getByRole('list', { name: 'Tickets' })).getAllByRole('listitem')

describe('Timeline of a large Project (PFI-326)', () => {
  it('draws the first 200 lines, says the whole count, and gives the focus to the first new line on "Show more"', async () => {
    api.getProjectSchedule.mockResolvedValue(many(600))
    mount()
    await screen.findByRole('button', { name: 'Show more (200/600)' })
    expect(labels()).toHaveLength(200)
    expect(document.querySelectorAll('[data-gantt-bar]')).toHaveLength(200)
    expect(labels()[0]!.getAttribute('aria-setsize')).toBe('600')
    expect(document.querySelector('.record-table')!.getAttribute('aria-rowcount')).toBe('601')
    // An arrow whose other end is not drawn is left out.
    expect(document.querySelectorAll('path.edge')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Show more (200/600)' }))
    expect(labels()).toHaveLength(300)
    expect(document.activeElement?.getAttribute('data-gantt-label')).toBe('201')
  })

  it('draws the lines with a bar first when there are more than 200, so it never opens without bars', async () => {
    const late = many(1000, 0).items.map((entry, at) => (at < 960 ? entry : { ...entry, schedule: plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540) }))
    api.getProjectSchedule.mockResolvedValue(schedule({ items: late, edges: [] }))
    mount()
    await screen.findByRole('button', { name: 'Show more (200/1,000)' })
    expect(document.querySelectorAll('[data-gantt-bar]')).toHaveLength(40)
    expect(labels()[0]!.querySelector('[data-gantt-label]')?.getAttribute('data-gantt-label') ?? labels()[0]!.getAttribute('data-gantt-label')).toBe('961')
  })

  it('holds the limit with more than 200 planned lines: the first 200 are planned ones', async () => {
    const items = many(500, 0).items.map((entry, at) => (at < 100 ? entry : { ...entry, schedule: plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540) }))
    api.getProjectSchedule.mockResolvedValue(schedule({ items, edges: [] }))
    mount()
    await screen.findByRole('button', { name: 'Show more (200/500)' })
    expect(labels()).toHaveLength(200)
    expect(document.querySelectorAll('[data-gantt-bar]')).toHaveLength(200)
    expect(document.querySelector('[data-gantt-label]')!.getAttribute('data-gantt-label')).toBe('101')
  })

  it('keeps the order of 200 lines or fewer, and changes it from 201', async () => {
    for (const [count, first] of [[200, '1'], [201, '201']] as const) {
      api.getProjectSchedule.mockResolvedValue(schedule({ items: many(count, 0).items.map((entry, at) => (at === count - 1 ? { ...entry, schedule: plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540) } : entry)), edges: [] }))
      mount()
      await waitFor(() => expect(document.querySelector('[data-gantt-label]')).toBeTruthy())
      expect(document.querySelector('[data-gantt-label]')!.getAttribute('data-gantt-label')).toBe(first)
      cleanup()
    }
  })

  it('draws the line of the Ticket a link opens, apart from the first 200, with its place', async () => {
    api.getProjectSchedule.mockResolvedValue(many(600))
    mount('?panel=ticket:500')
    await screen.findByRole('button', { name: 'Show more (200/600)' })
    expect(labels()).toHaveLength(201)
    expect(labels()[200]!.getAttribute('aria-posinset')).toBe('500')
    expect(screen.getByText('500 / 600')).toBeTruthy()
    // Opened from its line, it keeps the line when the panel closes, and the focus goes back to it.
    fireEvent.click(document.querySelector('[data-gantt-label="500"]')!)
    fireEvent.click(screen.getByRole('button', { name: 'close panel' }))
    expect(document.querySelector('[data-gantt-bar="500"]')).toBeTruthy()
    expect([document.activeElement?.getAttribute('data-gantt-bar'), document.activeElement?.getAttribute('data-gantt-label')]).toContain('500')
  })

  it('cuts the unplanned list on its own and focuses its first new entry', async () => {
    api.getProjectSchedule.mockResolvedValue(many(450, 100))
    mount()
    const region = await screen.findByRole('region', { name: 'Unplanned' })
    fireEvent.click(within(region).getByRole('button', { name: 'Show more (200/350)' }))
    expect(within(region).getAllByRole('listitem')).toHaveLength(300)
    expect(document.activeElement?.textContent).toContain('PFI-301')
  })
})

describe('Timeline', () => {
  it('draws a bar for each planned Ticket, an arrow for each dependency, and lists the unplanned work with its reason', async () => {
    mount()
    expect(await screen.findAllByRole('button', { name: /^PFI-1 Task 1, / })).toHaveLength(1)
    expect(screen.getByRole('button', { name: /^PFI-2 Task 2, / })).toBeTruthy()
    expect(document.querySelectorAll('path.edge')).toHaveLength(1)
    const unplanned = screen.getByRole('region', { name: 'Unplanned' })
    expect(within(unplanned).getByText('No work schedule')).toBeTruthy()
    expect(screen.getByText(/In Asia\/Seoul/)).toBeTruthy()
  })

  it('says which state each listed Sprint is in, so a cancelled one does not read like a completed one (PFI-258)', async () => {
    const sprint = (id: string, name: string, state: string) => ({ id, projectId: 'p', name, goal: null, state, startsOn: '2026-11-02', endsOn: '2026-11-13', version: 1, startedAt: '2026-11-03T00:00:00Z', endedAt: '2026-11-05T00:00:00Z', timeZone: 'UTC' })
    api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [sprint('s1', 'Done one', 'COMPLETED'), sprint('s2', 'Dropped one', 'CANCELED')], milestones: [] })
    mount()
    const rows = within(await screen.findByRole('list', { name: /Sprint/ })).getAllByRole('listitem')
    expect(rows[0]!.textContent).toContain('Done one · Completed · ')
    expect(rows[1]!.textContent).toContain('Dropped one · Canceled · ')
  })

  it('counts the actual days of a Sprint in the zone of the Sprint, not in UTC', async () => {
    // 03:00 on 3 November and 01:00 on 6 November in Seoul, which are still the day before in UTC.
    const sprint = { id: 's1', projectId: 'p', name: 'Early one', goal: null, state: 'COMPLETED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 1, startedAt: '2026-11-02T18:00:00Z', endedAt: '2026-11-05T16:00:00Z', timeZone: 'Asia/Seoul' }
    api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [sprint], milestones: [] })
    mount()
    const row = within(await screen.findByRole('list', { name: /Sprint/ })).getByRole('listitem')
    expect(row.textContent).toContain('2026-11-03 – 2026-11-06')
  })

  it('PFI-146: puts the axis head, the labels and the bars at twice the size when the root font size is 200 %', async () => {
    mount()
    await screen.findAllByRole('button', { name: /^PFI-1 Task 1, / })
    const bar = () => document.querySelector('[data-gantt-bar] rect:not(.hit)')!
    const head = Number(document.querySelector('.gantt-svg line.grid')!.getAttribute('y1'))
    const barHeight = Number(bar().getAttribute('height'))
    cleanup()
    document.documentElement.style.fontSize = '32px'
    try {
      mount()
      await screen.findAllByRole('button', { name: /^PFI-1 Task 1, / })
      expect(Number(document.querySelector('.gantt-svg line.grid')!.getAttribute('y1'))).toBe(head * 2)
      expect(Number(bar().getAttribute('height'))).toBe(barHeight * 2)
    } finally {
      document.documentElement.style.fontSize = ''
    }
  })

  it('offers to create the calendar when there is none, to someone who can manage it', async () => {
    api.getProjectSchedule.mockResolvedValue(schedule({ calendar: null }))
    mount()
    expect(await screen.findByRole('link', { name: /calendar/i })).toBeTruthy()
  })

  it('moves a start by a day with Alt+Right and sends the revision it was drawn from', async () => {
    api.updateTicket.mockResolvedValue({})
    mount()
    const bar = await screen.findByRole('button', { name: /^PFI-1 Task 1, / })
    fireEvent.keyDown(bar, { key: 'ArrowRight', altKey: true })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalledTimes(1))
    const [id, body] = api.updateTicket.mock.calls[0] as [string, { expectedRevision: number; schedule: Record<string, unknown> }]
    expect(id).toBe('1')
    expect(body.expectedRevision).toBe(3)
    expect(body.schedule.plannedStartAt).toBe('2026-11-03T00:00:00Z')
    expect(body.schedule).not.toHaveProperty('plannedEndAt')
  })

  it('lengthens by a work day with Alt+Shift+Right', async () => {
    api.updateTicket.mockResolvedValue({})
    mount()
    fireEvent.keyDown(await screen.findByRole('button', { name: /^PFI-1 Task 1, / }), { key: 'ArrowRight', altKey: true, shiftKey: true })
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalledTimes(1))
    expect((api.updateTicket.mock.calls[0][1] as { schedule: { durationMinutes: number } }).schedule.durationMinutes).toBe(540 + 480)
  })

  it('does not write when the person cannot edit, and says so', async () => {
    api.getProjectSchedule.mockResolvedValue(schedule({ canEdit: false }))
    mount()
    fireEvent.keyDown(await screen.findByRole('button', { name: /^PFI-1 Task 1, / }), { key: 'ArrowRight', altKey: true })
    expect(api.updateTicket).not.toHaveBeenCalled()
    expect(screen.getAllByText(/Read only/).length).toBeGreaterThan(0)
  })

  it('reports a revision conflict and reloads instead of overwriting', async () => {
    api.updateTicket.mockRejectedValue(Object.assign(new Error('conflict'), { code: 'version_conflict' }))
    mount()
    fireEvent.keyDown(await screen.findByRole('button', { name: /^PFI-1 Task 1, / }), { key: 'ArrowRight', altKey: true })
    await screen.findAllByText(/changed|conflict/i)
    await waitFor(() => expect(api.getProjectSchedule.mock.calls.length).toBeGreaterThan(1))
  })

  it('does not say that a change failed when its answer was lost, and reads the plan again', async () => {
    api.updateTicket.mockRejectedValue(new TypeError('Failed to fetch'))
    mount()
    fireEvent.keyDown(await screen.findByRole('button', { name: /^PFI-1 Task 1, / }), { key: 'ArrowRight', altKey: true })
    expect((await screen.findAllByText(/we do not know whether it was done/)).length).toBeGreaterThan(0)
    await waitFor(() => expect(api.getProjectSchedule.mock.calls.length).toBeGreaterThan(1))
  })

  it('reads every page of the list', async () => {
    api.getProjectSchedule.mockResolvedValueOnce(schedule({ items: [item('1', null)], edges: [], nextCursor: 'c2' })).mockResolvedValueOnce(schedule({ items: [item('2', null)], edges: [], nextCursor: null }))
    mount()
    await screen.findAllByText('Task 2')
    expect(api.getProjectSchedule).toHaveBeenCalledTimes(2)
    expect(api.getProjectSchedule.mock.calls[1][1]).toMatchObject({ cursor: 'c2' })
  })

  it('gives the focus back to the bar the Ticket was opened from when the panel closes', async () => {
    mount()
    const bar = await screen.findByRole('button', { name: /^PFI-1 Task 1, / })
    bar.focus()
    fireEvent.keyDown(bar, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('button', { name: 'close panel' }))
    await waitFor(() => expect(document.activeElement).toBe(bar))
  })

  it('shows a plan that contradicts a dependency as a conflict, explains it, and moves nothing', async () => {
    api.getProjectSchedule.mockResolvedValue(
      schedule({ items: [item('1', plan('2026-11-03T00:00:00Z', '2026-11-03T09:00:00Z', 540)), item('2', plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540))] }),
    )
    mount()
    expect(await screen.findByText(/1 schedule conflict\(s\)/)).toBeTruthy()
    expect(document.querySelectorAll('path.edge.conflict')).toHaveLength(1)
    expect(within(screen.getByRole('list', { name: 'Legend' })).getByText('Schedule conflict')).toBeTruthy()
    expect(api.updateTicket).not.toHaveBeenCalled()
  })

  it('has no critical path on it: no calculation, switch, table or marks, and a legend of the plan only', async () => {
    mount()
    const legend = await screen.findByRole('list', { name: 'Legend' })
    expect(within(legend).getByText('Today')).toBeTruthy()
    expect(within(legend).queryByText('Critical')).toBeNull()
    expect(within(legend).queryByText('Slack')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: /Calculate/ })).toBeNull()
    expect(screen.queryByText(/critical path/i)).toBeNull()
    expect(document.querySelectorAll('.edge.critical, .bar.critical, .cpm-bar, .cpm-table')).toHaveLength(0)
  })

  it('names who is assigned in the schedule table, and leaves a dash when nobody is', async () => {
    api.getProjectSchedule.mockResolvedValue(schedule({ items: [item('1', plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540), { assigneeName: 'Alice Kim' }), item('2', null)], edges: [] }))
    mount()
    const table = await screen.findByRole('region', { name: 'Schedule table' })
    expect(within(table).getByRole('columnheader', { name: 'Assignee' })).toBeTruthy()
    expect(within(table).getByText('Alice Kim')).toBeTruthy()
    const rows = within(table).getAllByRole('row')
    expect(within(rows[2]).getAllByText('—').length).toBeGreaterThanOrEqual(4)
  })

  it('opens either end of a schedule conflict from the banner', async () => {
    api.getProjectSchedule.mockResolvedValue(
      schedule({ items: [item('1', plan('2026-11-03T00:00:00Z', '2026-11-03T09:00:00Z', 540)), item('2', plan('2026-11-02T00:00:00Z', '2026-11-02T09:00:00Z', 540))] }),
    )
    mount()
    const note = (await screen.findByText(/1 schedule conflict\(s\)/)).closest('[role="note"]') as HTMLElement
    expect(within(note).getByRole('button', { name: 'Open PFI-1' })).toBeTruthy()
    expect(within(note).getByRole('button', { name: 'Open PFI-2' })).toBeTruthy()
  })

  it('fits the plan to the chart width it has, and follows that width while fitted (PFI-091 #7)', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600)
    mount()
    const group = await screen.findByRole('group', { name: 'Gantt chart' })
    // The a11y pass (axe, scrollable-region-focusable): the chart scrolls sideways, so the keyboard can reach and scroll it.
    const scroller = group.querySelector('.gantt-scroll')!
    expect(scroller.getAttribute('tabindex')).toBe('0')
    expect(scroller.getAttribute('role')).toBe('region')
    expect(scroller.getAttribute('aria-label')).toBeTruthy()
    const barWidth = () => Number(group.querySelector('[data-gantt-bar="1"] rect:not(.hit)')!.getAttribute('width'))
    const week = barWidth()
    fireEvent.click(screen.getByRole('radio', { name: 'Fit plan' }))
    // Two days of plan in 600 px: the axis' 6 days are 100 px each, held at the widest readable day (48 px), 3× the week's 16.
    await waitFor(() => expect(barWidth()).toBeCloseTo(week * 3, 5))
    width.mockReturnValue(120)
    act(() => { window.dispatchEvent(new Event('resize')) })
    await waitFor(() => expect(barWidth()).toBeCloseTo(week * 20 / 16, 5))
    width.mockRestore()
  })

  it('pans the chart with a mouse drag on its background, but not from a bar (which moves the bar)', async () => {
    mount()
    const group = await screen.findByRole('group', { name: 'Gantt chart' })
    const box = group.querySelector('.gantt-scroll') as HTMLElement
    // The test DOM has no pointer capture, which a bar's drag asks for.
    Object.assign(Element.prototype, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: vi.fn(() => false) })
    box.scrollLeft = 300
    fireEvent.pointerDown(box, { pointerType: 'mouse', button: 0, pointerId: 7, clientX: 500 })
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 380 })
    expect(box.scrollLeft).toBe(420)
    expect(box.classList.contains('is-panning')).toBe(true)
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 380 })
    expect(box.classList.contains('is-panning')).toBe(false)
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 100 })
    expect(box.scrollLeft).toBe(420)
    fireEvent.pointerDown(group.querySelector('[data-gantt-bar="1"]')!, { pointerType: 'mouse', button: 0, pointerId: 8, clientX: 500 })
    fireEvent.pointerMove(window, { pointerId: 8, clientX: 300 })
    expect(box.scrollLeft).toBe(420)
    fireEvent.pointerUp(window, { pointerId: 8, clientX: 300 })
  })

  it('opens the Ticket for a press on its bar, never for a drag (PFI-258)', async () => {
    api.updateTicket.mockResolvedValue({})
    mount()
    await screen.findByRole('button', { name: /^PFI-1 Task 1, / })
    Object.assign(Element.prototype, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn(), hasPointerCapture: vi.fn(() => false) })
    const bar = () => document.querySelector('[data-gantt-bar="1"]')!
    const handle = () => bar().querySelector('.bar-handle')!
    const opened = () => screen.queryByRole('button', { name: 'close panel' })
    // A browser sends a click after the pointer is let go, whether or not it travelled.
    const drag = (target: () => Element, ...xs: number[]) => {
      fireEvent.pointerDown(target(), { button: 0, pointerId: 1, clientX: 500 })
      for (const x of xs) fireEvent.pointerMove(target(), { pointerId: 1, clientX: x })
      fireEvent.pointerUp(target(), { pointerId: 1, clientX: xs.at(-1) ?? 500 })
      fireEvent.click(target())
    }
    drag(() => bar(), 700)
    expect(opened()).toBeNull()
    // It ends where it began.
    drag(() => bar(), 700, 500)
    expect(opened()).toBeNull()
    // By the resize handle, whose click reaches the bar.
    drag(handle, 700)
    expect(opened()).toBeNull()
    // Given up by the browser: no click follows, and the next press is a press.
    fireEvent.pointerDown(bar(), { button: 0, pointerId: 2, clientX: 500 })
    fireEvent.pointerMove(bar(), { pointerId: 2, clientX: 700 })
    fireEvent.pointerCancel(bar(), { pointerId: 2 })
    drag(() => bar())
    expect(opened()).not.toBeNull()
    fireEvent.click(opened()!)
    // A click without a press (assistive technology) after a drag opens too.
    drag(() => bar(), 700)
    fireEvent.click(bar())
    expect(opened()).not.toBeNull()
    fireEvent.click(opened()!)
    fireEvent.keyDown(bar(), { key: 'Enter' })
    expect(opened()).not.toBeNull()
  })

  it('brings today back into view from the Timeline toolbar', async () => {
    mount()
    const group = await screen.findByRole('group', { name: 'Gantt chart' })
    const box = group.querySelector('.gantt-scroll') as HTMLElement
    const scrollTo = vi.fn()
    box.scrollTo = scrollTo as unknown as typeof box.scrollTo
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(scrollTo).toHaveBeenCalledTimes(1)
    expect((scrollTo.mock.calls[0][0] as { left: number }).left).toBeGreaterThanOrEqual(0)
  })

  it('moves the "today" line on as days pass, without any other change to the page', async () => {
    // Only the clock and its interval are faked; the data still arrives through ordinary timers.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: new Date('2026-11-03T09:00:00Z') })
    try {
      mount()
      await screen.findAllByRole('button', { name: /^PFI-1 Task 1, / })
      const x = () => Number(document.querySelector('line.today')?.getAttribute('x1'))
      const first = x()
      expect(Number.isFinite(first)).toBe(true)
      act(() => { vi.advanceTimersByTime(24 * 3_600_000) })
      expect(x()).toBeGreaterThan(first)
    } finally {
      vi.useRealTimers()
    }
  })

  it('says a Project has no Tickets in its own words, not the chat\'s', async () => {
    api.getProjectSchedule.mockResolvedValue(schedule({ items: [], edges: [] }))
    mount()
    expect(await screen.findByText('This Project has no Tickets yet.')).toBeTruthy()
    expect(screen.queryByText(/No messages/)).toBeNull()
  })

  it('offers a retry when the timeline cannot be loaded', async () => {
    api.getProjectSchedule.mockRejectedValueOnce(new Error('down'))
    mount()
    expect((await screen.findByRole('alert')).textContent).toContain('could not be loaded')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: /^PFI-1 Task 1, / })).toBeTruthy()
  })

  it('tells that only the first part of a very long list is drawn instead of offering a button that is not there', async () => {
    // Each page holds other Tickets, as the server's cursor pages do; the last page still has a next cursor.
    let page = 0
    api.getProjectSchedule.mockImplementation(async () => {
      page += 1
      return schedule({ items: [item(`p${page}`, null)], edges: [], nextCursor: 'more' })
    })
    mount()
    expect(await screen.findByText(/only the first 5 are drawn/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull()
  })

  it('names the length of a working day where the keys step by one', async () => {
    mount()
    expect(await screen.findByText(/changes the work time by a working day \(/)).toBeTruthy()
  })
})
