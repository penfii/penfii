import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { CalendarDefinition, ProjectCalendarView } from '@penfii/contracts'

const api = vi.hoisted(() => ({ getProjectCalendar: vi.fn(), putProjectCalendar: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { CalendarSection } from './ProjectPlanSettings'
import { draftFrom, mergeCalendar, withHoliday, type CalendarDraft } from './calendarDraft'
import { createQueryClient } from '../../data/queryClient'
import { queryKeys } from '../../data/queryKeys'
import { renderWithProviders } from '../../test/renderWithProviders'

const hours = [{ from: '09:00', to: '18:00' }]
const definition = (over: Partial<CalendarDefinition> = {}): CalendarDefinition => ({ version: 1, week: { mon: hours, tue: hours }, holidays: [], ...over })
const view = (version: number, over: Partial<CalendarDefinition> = {}): ProjectCalendarView => ({
  calendar: { projectId: 'p', version, timeZone: 'Asia/Seoul', definition: definition(over), updatedAt: '2026-10-20T00:00:00Z' },
  suggestion: null,
  canManage: true,
})
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement
const type = (name: string, value: string) => fireEvent.change(input(name), { target: { value } })
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const conflictError = new ApiError(409, 'calendar_version_conflict', 'x')

async function mount() {
  const client = createQueryClient()
  renderWithProviders(<CalendarSection projectId="p" />, { client })
  await screen.findByLabelText('Mon From')
  return client
}
/** The calendar as someone else left it arrives in this tab. */
async function arrives(client: ReturnType<typeof createQueryClient>, answer: ProjectCalendarView) {
  api.getProjectCalendar.mockResolvedValue(answer)
  await act(() => client.invalidateQueries({ queryKey: queryKeys.projectCalendar('p') }))
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getProjectCalendar.mockReset().mockResolvedValue(view(1))
  api.putProjectCalendar.mockReset()
})
afterEach(cleanup)

describe('The calendar form keeps what was typed (PFI-252)', () => {
  it('keeps hours, holidays and the half-typed holiday through a refused save and the read after it', async () => {
    api.putProjectCalendar.mockRejectedValue(conflictError)
    await mount()
    type('Tue To', '16:30')
    type('Holiday date', '2026-12-25')
    type('Holiday name', 'Christmas')
    press('Add a holiday')
    type('Holiday name', 'half typed')
    api.getProjectCalendar.mockResolvedValue(view(2, { week: { mon: hours, tue: [{ from: '10:30', to: '18:00' }] } }))
    press('Save calendar')
    expect((await screen.findByRole('alert')).textContent).toContain('Someone else saved first')
    await waitFor(() => expect(api.getProjectCalendar).toHaveBeenCalledTimes(2))
    await screen.findByText('Version 2')
    expect(input('Tue To').value).toBe('16:30')
    expect(screen.getByText('Christmas', { exact: false })).toBeTruthy()
    expect(input('Holiday name').value).toBe('half typed')
    expect(screen.getByRole('alert').textContent).toContain('Someone else saved first')
  })

  it('applies my changes on the latest calendar and saves both', async () => {
    api.putProjectCalendar.mockRejectedValueOnce(conflictError)
    await mount()
    type('Tue To', '16:30')
    api.getProjectCalendar.mockResolvedValue(view(2, { week: { mon: hours, tue: [{ from: '10:30', to: '18:00' }] } }))
    press('Save calendar')
    await screen.findByRole('alert')
    press('Apply my changes to the latest')
    expect(await screen.findByText(/Check them, then save/)).toBeTruthy()
    expect(input('Tue From').value).toBe('10:30')
    expect(input('Tue To').value).toBe('16:30')
    api.putProjectCalendar.mockResolvedValue({ ...view(3).calendar!, definition: definition({ week: { mon: hours, tue: [{ from: '10:30', to: '16:30' }] } }) })
    press('Save calendar')
    await waitFor(() => expect(api.putProjectCalendar).toHaveBeenCalledTimes(2))
    expect(api.putProjectCalendar.mock.calls[1]![1]).toMatchObject({ expectedVersion: 2, definition: { week: { tue: [{ from: '10:30', to: '16:30' }] } } })
  })

  it('shows the latest value of what both changed, and takes it on request', async () => {
    api.putProjectCalendar.mockRejectedValueOnce(conflictError)
    await mount()
    type('Tue From', '11:00')
    api.getProjectCalendar.mockResolvedValue(view(2, { week: { mon: hours, tue: [{ from: '10:30', to: '18:00' }] } }))
    press('Save calendar')
    await screen.findByRole('alert')
    press('Apply my changes to the latest')
    expect(await screen.findByText(/Changed by both: Tue From/)).toBeTruthy()
    expect(input('Tue From').value).toBe('11:00')
    press('Tue From Use latest value')
    expect(input('Tue From').value).toBe('10:30')
  })

  it('sends the version the editing started from after someone else saved', async () => {
    api.putProjectCalendar.mockRejectedValue(conflictError)
    const client = await mount()
    type('Tue To', '16:30')
    await arrives(client, view(2))
    await screen.findByText('This was changed elsewhere.')
    press('Save calendar')
    await waitFor(() => expect(api.putProjectCalendar).toHaveBeenCalledTimes(1))
    expect(api.putProjectCalendar.mock.calls[0]![1].expectedVersion).toBe(1)
  })

  it('keeps the form when a later read fails for a while', async () => {
    const client = await mount()
    type('Tue To', '16:30')
    api.getProjectCalendar.mockRejectedValue(new ApiError(500, 'internal', 'x'))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.projectCalendar('p') }))
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load the latest values')
    expect(input('Tue To').value).toBe('16:30')
  })

  it('shows nothing of the calendar once refused, and a save answered late does not bring it back', async () => {
    let answer!: (stored: unknown) => void
    api.putProjectCalendar.mockReturnValue(new Promise((done) => { answer = done }))
    const client = await mount()
    type('Holiday date', '2026-12-25')
    type('Holiday name', 'Christmas')
    press('Save calendar')
    await waitFor(() => expect(api.putProjectCalendar).toHaveBeenCalledTimes(1))
    api.getProjectCalendar.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    await act(() => client.invalidateQueries({ queryKey: queryKeys.projectCalendar('p') }))
    expect((await screen.findByRole('alert')).textContent).toContain('You can no longer see these settings')
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Christmas')
    expect(screen.queryByLabelText('Mon From')).toBeNull()
    await act(async () => answer(view(2).calendar))
    expect(screen.queryByLabelText('Mon From')).toBeNull()
  })

  it('says that the calendar could not be loaded when the first read is refused', async () => {
    api.getProjectCalendar.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    renderWithProviders(<CalendarSection projectId="p" />, { client: createQueryClient() })
    expect((await screen.findByRole('alert')).textContent).toBe('The calendar could not be loaded.')
  })
})

const draft = (over: Partial<CalendarDraft> = {}): CalendarDraft => ({ ...draftFrom('UTC', definition()), ...over })
const holidays = (...list: Array<[string, string]>) => list.map(([date, name]) => ({ date, name }))
const namedDay = { date: '2026-01-01', name: 'New year' }

describe('mergeCalendar', () => {
  it('pairs holidays by date: added, removed and renamed on both sides', () => {
    const base = draft({ holidays: holidays(['2026-01-01', 'A'], ['2026-03-01', 'B'], ['2026-05-05', 'C']) })
    // Mine: renames A, removes B, adds D. Theirs: removes A, renames C, adds E.
    const mine = draft({ holidays: holidays(['2026-01-01', 'A2'], ['2026-05-05', 'C'], ['2026-06-06', 'D']) })
    const latest = draft({ holidays: holidays(['2026-03-01', 'B'], ['2026-05-05', 'C2'], ['2026-08-15', 'E']) })
    const { merged, both } = mergeCalendar(base, mine, latest)
    expect(merged.holidays).toEqual(holidays(['2026-01-01', 'A2'], ['2026-05-05', 'C2'], ['2026-06-06', 'D'], ['2026-08-15', 'E']))
    expect(both.map((clash) => clash.key)).toEqual(['holiday:2026-01-01'])
    expect(both[0]!.take(merged).holidays.map((item) => item.date)).not.toContain('2026-01-01')
  })

  it('takes the whole day when a side changed its number of intervals', () => {
    const lunch = [{ from: '09:00', to: '12:00' }, { from: '13:00', to: '18:00' }]
    const base = draft()
    const mine = draft({ week: { ...base.week, mon: lunch } })
    const latest = draft({ week: { ...base.week, mon: [{ from: '10:00', to: '18:00' }] } })
    const { merged, both } = mergeCalendar(base, mine, latest)
    expect(merged.week.mon).toEqual(lunch)
    expect(both.map((clash) => clash.key)).toEqual(['day:mon'])
    expect(both[0]!.take(merged).week.mon).toEqual([{ from: '10:00', to: '18:00' }])
  })

  it('keeps the half-typed holiday and what only they changed', () => {
    const base = draft()
    const latest = draft({ zone: 'Asia/Seoul', holidays: withHoliday([], namedDay.date, namedDay.name) })
    const { merged, both } = mergeCalendar(base, draft({ pendingName: 'typing' }), latest)
    expect(merged.zone).toBe('Asia/Seoul')
    expect(merged.holidays).toEqual([namedDay])
    expect(merged.pendingName).toBe('typing')
    expect(both).toEqual([])
  })
})
