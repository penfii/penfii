import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import type { RevisionDetail, RevisionSnapshot, RevisionSummary, Ticket } from '@penfii/contracts'
import { useQuery } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureTicket } from './testFixtures'

const api = vi.hoisted(() => ({ getTicket: vi.fn(), getTicketRevisions: vi.fn(), getTicketRevision: vi.fn(), getTicketAttachments: vi.fn(), restoreTicket: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'
import { useHistoryAddress } from '../history/historyAddress'
import { TicketHistory } from './TicketHistory'
import { adoptUser, signedOutByAnotherTab } from '../../app/userBoundary'
import { changedFields } from './ticketSnapshot'

const summary = (revisionNo: number): RevisionSummary => ({
  revisionNo, actorUserId: 'u', actorName: 'Kim', recordedAt: '2026-12-01T09:00:00Z', restoreSourceRevisionNo: null, changedFields: ['title'],
})
const snapshot = (over: Partial<RevisionSnapshot> = {}): RevisionSnapshot => ({
  title: 'Title', descriptionMd: 'the same text', status: { id: 's1', name: 'Todo' }, type: null, priority: 'LOW', assignee: null, dueOn: null,
  labels: [], parent: null, estimate: null, schedule: null, ...over,
})
/** Three rows with a gap: the number before 456793 in the list is 3. */
const SNAPSHOTS: Record<number, RevisionSnapshot> = {
  456793: snapshot({ title: 'New title', priority: 'HIGH', descriptionMd: 'new words' }),
  3: snapshot({ title: 'Old title', descriptionMd: 'old words' }),
  2: snapshot({ title: 'Old title', descriptionMd: 'old words', priority: null }),
}
let ticket: Ticket
let now: number

const detail = (revisionNo: number, withSnapshot: boolean): RevisionDetail => ({
  revisionNo, currentRevisionNo: now, actorUserId: 'u', actorName: 'Kim', recordedAt: '2026-12-01T09:00:00Z', restoreSourceRevisionNo: null,
  changesFromPrevious: [],
  changesToCurrent: [
    { field: 'title', from: SNAPSHOTS[revisionNo]!.title, to: ticket.title },
    { field: 'priority', from: 'LOW', to: 'HIGH' },
    { field: 'status', from: 'Todo', to: 'Done' },
    { field: 'type', from: 'Bug', to: null },
    { field: 'labels', from: ['ops'], to: [] },
  ],
  restorable: [
    { field: 'title', applicable: true, reason: null },
    { field: 'priority', applicable: true, reason: null },
    { field: 'type', applicable: false, reason: 'field_not_restorable_after_move' },
    { field: 'labels', applicable: false, reason: 'something_new' },
  ],
  ...(withSnapshot ? { snapshot: SNAPSHOTS[revisionNo] } : {}),
})

function Window() {
  const address = useHistoryAddress()
  const live = useQuery(queries.ticket('a')).data
  return live && address.record !== null ? <TicketHistory ticket={live} canEdit address={address} /> : null
}
const mount = (record = 'current') => renderWithProviders(<><Window /><NoticeHost /></>, { route: `/?history=${record}` })
const button = (name: string | RegExp) => screen.findByRole('button', { name, hidden: true })
const press = async (name: string | RegExp) => { const found = await button(name); await act(async () => { fireEvent.click(found) }) }
const box = (name: string) => screen.findByRole<HTMLInputElement>('checkbox', { name, hidden: true })
const tick = async (name: string) => { const found = await box(name); await act(async () => { fireEvent.click(found) }) }
const text = () => document.querySelector('.hview-text')!.textContent

beforeEach(() => {
  // Someone is signed in, also after a test that signed out: CI shuffles the tests, and a sign-out lasts until the next sign-in.
  adoptUser('u')
  localStorage.setItem('penfii.locale', 'en-US')
  now = 456793
  ticket = fixtureTicket({ id: 'a', revisionNo: 456793, title: 'New title', descriptionMd: 'new words', priority: 'HIGH' })
  for (const fn of Object.values(api)) fn.mockReset()
  api.getTicket.mockImplementation(async () => ticket)
  api.getTicketRevisions.mockResolvedValue({ items: [456793, 3, 2].map(summary), nextBefore: null })
  api.getTicketRevision.mockImplementation(async (_: string, no: number, options?: { snapshot?: boolean }) => detail(no, options?.snapshot === true))
  api.getTicketAttachments.mockResolvedValue([])
})
afterEach(() => { dismissNotice(); cleanup() })

describe('a Ticket history window (PFI-349)', () => {
  it('compares the newest version with the next row of the list, fields in a table and the description as text', async () => {
    mount()
    const table = await screen.findByRole('table', { hidden: true })
    const row = within(table).getByRole('rowheader', { name: 'Priority', hidden: true }).closest('tr')!
    expect(row.textContent).toBe('PriorityLowHigh')
    expect(api.getTicketRevision.mock.calls.map((call) => call[1]).sort()).toEqual([3, 456793])
    await waitFor(() => expect(text()).toContain('words'))
    expect(screen.queryByRole('button', { name: 'Choose fields to restore…', hidden: true })).toBeNull()
  })

  it.each([
    ['a word past 2,000 characters', `${'same '.repeat(500)}before`, `${'same '.repeat(500)}after`, 'before', 'after'],
    ['formatting alone', 'a plain word', 'a **plain** word', 'plain', 'plain'],
  ])('shows a change of %s', async (_, before, after, gone, came) => {
    const changed: Record<number, RevisionSnapshot> = { 456793: snapshot({ descriptionMd: after }), 3: snapshot({ descriptionMd: before }) }
    api.getTicketRevision.mockImplementation(async (_id: string, no: number) => ({ ...detail(no, false), snapshot: changed[no] }))
    mount()
    await waitFor(() => expect(document.querySelector('.hview-text ins, .hview-text [data-change]')).not.toBeNull())
    await waitFor(() => expect(text()).toContain(came))
    expect(text()).toContain(gone)
  })

  it('says that the Ticket can no longer be seen, with no old text and nothing to try again', async () => {
    api.getTicketRevisions.mockRejectedValue(new ApiError(404, 'not_found', 'no'))
    mount()
    expect(await screen.findByText('You can no longer see this Ticket.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Try again', hidden: true })).toBeNull()
  })

  it('shows the error with a retry when the page that holds the row before cannot be read', async () => {
    let fail = true
    api.getTicketRevisions.mockImplementation(async (_: string, { before }: { before: number | null }) => {
      if (before === null) return { items: [456793, 3].map(summary), nextBefore: 3 }
      if (fail) throw new ApiError(500, 'internal', 'down')
      return { items: [summary(2)], nextBefore: null }
    })
    mount('3')
    const retry = await button('Try again')
    expect(document.querySelector('.hview-text table')).toBeNull()
    fail = false
    await act(async () => { fireEvent.click(retry) })
    expect(await screen.findByRole('table', { hidden: true })).toBeTruthy()
  })

  it('shows the first version whole, with what it stored and what a version does not', async () => {
    mount('2')
    expect(await screen.findByText('Comments, attachments, dependencies, Sprints and Milestones are not stored in a version.')).toBeTruthy()
    await waitFor(() => expect(text()).toContain('old words'))
    expect(api.getTicketRevision).toHaveBeenCalledTimes(1)
  })

  it('restores only what is ticked, from the revision compared, and says what was left out', async () => {
    api.restoreTicket.mockResolvedValue({ ...fixtureTicket({ id: 'a', revisionNo: 456794 }), restore: { applied: ['title'], skipped: [{ field: 'priority', reason: 'estimate_unit_changed' }] } })
    mount('3')
    await press('Choose fields to restore…')
    expect((await box('Title')).checked).toBe(false)
    expect(await button('Restore 0 selected')).toHaveProperty('disabled', true)
    // What cannot be put back says why; a reason this build does not know is still a sentence.
    expect(await box('Work type')).toHaveProperty('disabled', true)
    expect(screen.getByText('From before the move to this Project, so it cannot be restored')).toBeTruthy()
    expect(screen.getByText('It cannot be put back now')).toBeTruthy()
    expect(screen.queryByRole('checkbox', { name: 'State', hidden: true })).toBeNull()
    // Nothing ticked: the text is compared with itself.
    expect(document.querySelector('.hview-text del')).toBeNull()
    await tick('Title')
    await waitFor(() => expect(document.querySelector('.hview-text del')?.textContent).toBe('New'))
    await tick('Priority')
    await press('Restore 2 selected')
    expect(api.restoreTicket).toHaveBeenCalledWith('a', { expectedRevision: 456793, sourceRevision: 3, fields: ['title', 'priority'] }, expect.any(String))
    expect(await screen.findByText('Restored as v456794. Not restored: Priority: The Project now estimates in another unit')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog', { hidden: true })).toBeNull())
  })

  it('compares again after a conflict, keeps the choice and asks again only when pressed', async () => {
    api.restoreTicket.mockImplementationOnce(async () => {
      now = 456794
      ticket = { ...ticket, revisionNo: 456794, title: 'Their title' }
      throw new ApiError(409, 'version_conflict', 'stale')
    }).mockResolvedValue({ ...ticket, revisionNo: 456795 })
    mount('3')
    await press('Choose fields to restore…')
    await tick('Title')
    await press('Restore 1 selected')
    expect(await screen.findByText(/compared again with the values now/)).toBeTruthy()
    expect((await box('Title')).checked).toBe(true)
    expect(api.restoreTicket).toHaveBeenCalledTimes(1)
    await press('Restore 1 selected')
    expect(api.restoreTicket).toHaveBeenLastCalledWith('a', { expectedRevision: 456794, sourceRevision: 3, fields: ['title'] }, expect.any(String))
  })

  // Outside its Project a Ticket has no feed: either side can be behind, and the window brings them together itself.
  const held = () => {
    let release!: (fail?: boolean) => void
    const waiting = new Promise<void>((resolve, reject) => { release = (fail) => (fail ? reject(new ApiError(500, 'internal', 'down')) : resolve()) })
    return { waiting, release: async (fail?: boolean) => { await act(async () => { release(fail) }) } }
  }
  const open = async () => {
    mount('3')
    // The window has the Ticket it opened with; whatever happens next happens behind it.
    const choose = await button('Choose fields to restore…')
    api.getTicket.mockClear()
    return () => act(async () => { fireEvent.click(choose) })
  }

  it('reads the Ticket once when the comparison is ahead of it, and offers the restore', async () => {
    const press_ = await open()
    now = 456794
    const read = held()
    api.getTicket.mockImplementation(async () => { await read.waiting; return { ...ticket, revisionNo: 456794 } })
    await press_()
    await waitFor(() => expect(api.getTicket).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('checkbox', { name: 'Title', hidden: true })).toBeNull()
    await read.release()
    expect(await box('Title')).toBeTruthy()
    expect(api.getTicket).toHaveBeenCalledTimes(1)
  })

  it('reads the comparison once when the Ticket is ahead of it', async () => {
    const press_ = await open()
    now = 456792
    const read = held()
    let reads = 0
    api.getTicketRevision.mockImplementation(async (_: string, no: number, options?: { snapshot?: boolean }) => {
      if (options?.snapshot !== true && ++reads === 2) { await read.waiting; now = 456793 }
      return detail(no, options?.snapshot === true)
    })
    await press_()
    await waitFor(() => expect(reads).toBe(2))
    expect(screen.queryByRole('checkbox', { name: 'Title', hidden: true })).toBeNull()
    await read.release()
    expect(await box('Title')).toBeTruthy()
    expect(reads).toBe(2)
  })

  it('says that the read failed and reads again when asked', async () => {
    const press_ = await open()
    now = 456794
    api.getTicket.mockRejectedValue(new ApiError(500, 'internal', 'down'))
    await press_()
    expect(await screen.findByText(/could not be read/)).toBeTruthy()
    expect(api.getTicket).toHaveBeenCalledTimes(1)
    api.getTicket.mockResolvedValue({ ...ticket, revisionNo: 456794 })
    await press('Try again')
    expect(await box('Title')).toBeTruthy()
  })

  it('goes round once more after a save during the read, and then says that the Ticket keeps changing', async () => {
    const press_ = await open()
    now = 456794
    // Each read of the Ticket finds that someone has saved again since the comparison, and the next comparison is older still.
    api.getTicket.mockImplementation(async () => ({ ...ticket, revisionNo: ticket.revisionNo }))
    await press_()
    expect(await screen.findByText(/keeps changing/)).toBeTruthy()
    expect(api.getTicket).toHaveBeenCalledTimes(2)
    api.getTicket.mockResolvedValue({ ...ticket, revisionNo: 456794 })
    await press('Compare again')
    expect(await box('Title')).toBeTruthy()
  })

  it('shows the error with a retry when the values now cannot be read at all', async () => {
    api.getTicketRevision.mockImplementation(async (_: string, no: number, options?: { snapshot?: boolean }) => {
      if (options?.snapshot !== true) throw new ApiError(500, 'internal', 'down')
      return detail(no, true)
    })
    mount('3')
    await press('Choose fields to restore…')
    expect(await screen.findByText(/could not be read/)).toBeTruthy()
    api.getTicketRevision.mockImplementation(async (_: string, no: number, options?: { snapshot?: boolean }) => detail(no, options?.snapshot === true))
    await press('Try again')
    expect(await box('Title')).toBeTruthy()
  })

  it('keeps a newer Ticket over an older answer, and focuses the choice and then its button', async () => {
    const { client } = mount('3')
    await press('Choose fields to restore…')
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Restore fields from v3'))
    await press(/Back to the comparison/)
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Choose fields to restore…'))
    let release!: () => void
    api.restoreTicket.mockImplementation(() => new Promise((resolve) => { release = () => resolve({ ...ticket, revisionNo: 456794 }) }))
    await press('Choose fields to restore…')
    await tick('Title')
    await press('Restore 1 selected')
    expect(await button(/Back to the comparison/)).toHaveProperty('disabled', true)
    client.setQueryData(queryKeys.ticket('a'), { ...ticket, revisionNo: 456795 })
    // The read after the answer would mend it; here it fails.
    api.getTicket.mockRejectedValue(new ApiError(500, 'internal', 'down'))
    await act(async () => { release() })
    expect(client.getQueryData<Ticket>(queryKeys.ticket('a'))?.revisionNo).toBe(456795)
  })

  it('tells nothing apart that only moved, and marks only the labels that were added or removed', () => {
    const before = snapshot({ status: { id: 'a', name: 'Todo' }, type: { name: 'Bug' }, labels: [{ id: 'l2', name: 'beta' }, { id: 'l1', name: 'alpha' }] })
    const after = snapshot({ status: { id: 'b', name: 'Todo' }, type: { id: 't', name: 'Bug' }, labels: [{ id: 'm1', name: 'alpha' }, { id: 'm3', name: 'gamma' }] })
    expect(changedFields(before, after)).toEqual([{
      field: 'labels', from: ['alpha', 'beta'], to: ['alpha', 'gamma'],
      parts: { from: [{ name: 'alpha', marked: false }, { name: 'beta', marked: true }], to: [{ name: 'alpha', marked: false }, { name: 'gamma', marked: true }] },
    }])
  })

  it('says in Korean which version a restore made', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    api.restoreTicket.mockResolvedValue({ ...ticket, revisionNo: 456794 })
    mount('3')
    await press('항목 골라 복원…')
    await tick('제목')
    await press('선택한 1개 항목 복원')
    expect(await screen.findByText(/v456794로 복원했습니다\./)).toBeTruthy()
  })

  it.each([
    ['a conflict', new ApiError(409, 'version_conflict', 'stale'), 'Not restored: the Ticket changed in the meantime.'],
    ['no answer', new Error('down'), 'Could not tell whether it was restored.'],
  ])('tells %s after the window was left, with nothing to press', async (_, error, said) => {
    let refuse!: () => void
    api.restoreTicket.mockImplementation(() => new Promise((_resolve, reject) => { refuse = () => reject(error) }))
    mount('3')
    await press('Choose fields to restore…')
    await tick('Title')
    await press('Restore 1 selected')
    await press(/Close/)
    await act(async () => { refuse() })
    expect(await screen.findByText(said)).toBeTruthy()
  })

  it('says after a move that the choice was closed, and not in a later opening or after the session', async () => {
    const at = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at)
    const moved = () => screen.queryByText(/moved to another Project/)
    const openChoiceAndTearDown = async () => {
      ticket = { ...ticket, projectId: 'p' }
      const { unmount } = mount('3')
      await press('Choose fields to restore…')
      // The choice is open before the window goes; without it there would be nothing to tell of.
      await box('Title')
      // The window goes with the address still in place: nobody closed it.
      window.history.replaceState(window.history.state, '', '?history=3')
      unmount()
    }
    const openElsewhere = async () => {
      ticket = { ...ticket, projectId: 'q' }
      const { unmount } = mount('3')
      await button('Choose fields to restore…')
      const said = moved() !== null
      unmount()
      return said
    }
    await openChoiceAndTearDown()
    expect(await openElsewhere()).toBe(true)
    await openChoiceAndTearDown()
    clock.mockReturnValue(at + 60_000)
    expect(await openElsewhere()).toBe(false)
    clock.mockRestore()
    window.history.replaceState(null, '', '/')
  })

  it('does not say it compared again when the new values could not be read', async () => {
    api.restoreTicket.mockImplementation(async () => {
      api.getTicketRevision.mockRejectedValue(new ApiError(500, 'internal', 'down'))
      throw new ApiError(409, 'version_conflict', 'stale')
    })
    mount('3')
    await press('Choose fields to restore…')
    await tick('Title')
    await press('Restore 1 selected')
    expect(await screen.findByText(/new values could not be read/)).toBeTruthy()
    expect(screen.queryByText(/compared again/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Restore 1 selected', hidden: true })).toBeNull()
  })

  it('leaves no notice behind when the session is over', async () => {
    let refuse!: () => void
    api.restoreTicket.mockImplementation(() => new Promise((_resolve, reject) => { refuse = () => reject(new Error('session_changed')) }))
    mount('3')
    await press('Choose fields to restore…')
    await tick('Title')
    await press('Restore 1 selected')
    await press(/Close/)
    signedOutByAnotherTab()
    await act(async () => { refuse() })
    expect(screen.queryByText(/Could not tell/)).toBeNull()
  })
})
