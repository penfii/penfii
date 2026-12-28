import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { fixtureBoard, fixtureWorkflow, fixtureTicket } from './testFixtures'

// UI-4 P-2: what is kept of a field edited in place goes when that text is saved or discarded, and holds the field while offered.
const api = vi.hoisted(() => ({
  me: vi.fn(), getTicket: vi.fn(), updateTicket: vi.fn(), createTicketComment: vi.fn(), getTicketComments: vi.fn(), getProjectBoard: vi.fn(),
  getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketChildren: vi.fn(),
  getProjectLabels: vi.fn(), getTicketDependencies: vi.fn(), getProjectPlanning: vi.fn(), getTicketActivity: vi.fn(), getTicketReferences: vi.fn(),
  getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), serverInfo: vi.fn(), getDocTemplates: vi.fn(), updateSprint: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
vi.mock('./live', () => ({ useProjectLive: () => undefined }))

import { keepEdit, keptEditBase, readKeptEdit } from '../../app/keptEdit'
import { renderWithProviders } from '../../test/renderWithProviders'
import { DescriptionSection, TicketPanel } from './TicketPanel'
import { I18nProvider } from '../../i18n/I18nProvider'

const ticket = fixtureTicket({ id: 't1', projectId: 'p', revisionNo: 1, title: 'Saved title', descriptionMd: 'Saved text' })
const titleKept = keptEditBase('u0', 'ticket-title', 't1')
const descriptionKept = keptEditBase('u0', 'ticket-description', 't1')

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.com' })
  api.getTicket.mockResolvedValue(ticket)
  api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket]))
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'P', teamIds: [] }], channels: [], dms: [] })
  for (const list of [api.getTicketComments, api.getProjectMembers, api.getProjectTicketTypes, api.getTicketChildren, api.getProjectLabels, api.getFavorites, api.getLater, api.getDocTemplates]) list.mockResolvedValue([])
  api.getTicketDependencies.mockResolvedValue({ ticketId: 't1', blockedBy: [], blocks: [], related: [], canEdit: true, canWaive: false })
  api.getTicketActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.getTicketReferences.mockResolvedValue({ items: [], nextCursor: null })
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getProjectPlanning.mockResolvedValue({ canManage: true, milestones: [], sprints: [] })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

const openPanel = () => renderWithProviders(<TicketPanel ticketId="t1" onClose={vi.fn()} onOpenTicket={vi.fn()} />, { route: '/w/w/projects/p/work' })
const titleField = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Title' })
const offer = () => screen.queryByRole('group', { name: 'You have an edit that was not saved' })
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
const keep = (base: string | null, text: string, initial: string) => keepEdit(base, { text, initial, version: 1 })

/** A save that is answered when the test says. */
function held(answer: unknown) {
  const control: { succeed?: () => void } = {}
  api.updateTicket.mockImplementation(() => new Promise((resolve) => { control.succeed = () => resolve(answer) }))
  return control
}

async function saveTitleAndLeave() {
  const answer = held(ticket)
  const view = openPanel()
  const field = await titleField()
  await waitFor(() => expect(api.me).toHaveBeenCalled())
  fireEvent.focus(field)
  type(field, 'Typed title')
  await waitFor(() => expect(readKeptEdit(titleKept)?.text).toBe('Typed title'))
  fireEvent.keyDown(field, { key: 'Enter' })
  await waitFor(() => expect(answer.succeed).toBeTruthy())
  view.unmount()
  return answer
}

describe('a title saved as the panel closes', () => {
  it('is not kept once the answer comes', async () => {
    const answer = await saveTitleAndLeave()
    await act(async () => answer.succeed!())
    expect(readKeptEdit(titleKept)).toBeNull()
  })

  it('leaves what was typed since', async () => {
    const answer = await saveTitleAndLeave()
    keep(titleKept, 'Typed since', 'Typed title')
    await act(async () => answer.succeed!())
    expect(readKeptEdit(titleKept)?.text).toBe('Typed since')
  })
})

describe('the title field while its kept edit is offered', () => {
  it('cannot be typed in, goes to the offer when chosen, and is as before after Continue', async () => {
    keep(titleKept, 'Kept title', 'Saved title')
    openPanel()
    await waitFor(() => expect(offer()).toBeTruthy())
    const field = await titleField()
    expect(field.readOnly).toBe(true)
    const resume = within(offer()!).getByRole('button', { name: 'Continue editing' })
    act(() => field.focus())
    expect(document.activeElement).toBe(resume)
    // Back from the offer: the focus can stay on the field, a click goes to the offer again.
    act(() => field.focus())
    expect(document.activeElement).toBe(field)
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(readKeptEdit(titleKept)?.text).toBe('Kept title')
    fireEvent.click(field)
    expect(document.activeElement).toBe(resume)
    fireEvent.click(resume)
    // At once, not a frame later, when the person may have left the field again.
    expect(document.activeElement).toBe(field)
    await waitFor(() => expect(field.value).toBe('Kept title'))
    expect(field.readOnly).toBe(false)
  })

  it('opens when the offer is discarded', async () => {
    keep(titleKept, 'Kept title', 'Saved title')
    openPanel()
    await waitFor(() => expect(offer()).toBeTruthy())
    fireEvent.click(within(offer()!).getByRole('button', { name: 'Discard the unsaved edit' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(offer()).toBeNull())
    expect((await titleField()).readOnly).toBe(false)
  })
})

describe('leaving a typed title without saving it', () => {
  it.each([
    ['Escape', (field: HTMLElement) => fireEvent.keyDown(field, { key: 'Escape' })],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel title edit' }))],
  ])('by %s drops what was kept of it', async (_by, leave) => {
    openPanel()
    const field = await titleField()
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    fireEvent.focus(field)
    type(field, 'Typed title')
    await waitFor(() => expect(readKeptEdit(titleKept)?.text).toBe('Typed title'))
    leave(field)
    expect(field.value).toBe('Saved title')
    expect(readKeptEdit(titleKept)).toBeNull()
    expect(api.updateTicket).not.toHaveBeenCalled()
  })
})

describe('discarding my changes in a conflict', () => {
  const refuse = () => {
    api.updateTicket.mockRejectedValue(new ApiError(409, 'version_conflict', 'changed', { currentRevision: 2 }))
    api.getTicket.mockResolvedValueOnce(ticket).mockResolvedValue({ ...ticket, revisionNo: 2, title: 'Theirs', descriptionMd: 'Their text' })
  }
  const discardFromBanner = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Discard mine…' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Discard my changes and load the latest' })[0]!)
  }

  it('drops the kept title', async () => {
    refuse()
    openPanel()
    const field = await titleField()
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    fireEvent.focus(field)
    type(field, 'Mine')
    fireEvent.keyDown(field, { key: 'Enter' })
    await discardFromBanner()
    await waitFor(() => expect(field.value).toBe('Theirs'))
    expect(readKeptEdit(titleKept)).toBeNull()
  })

  it('or re-applying mine, answered after the panel closed, leaves nothing kept', async () => {
    refuse()
    const view = openPanel()
    const field = await titleField()
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    fireEvent.focus(field)
    type(field, 'Mine')
    fireEvent.keyDown(field, { key: 'Enter' })
    const apply = await screen.findByRole('button', { name: 'Re-apply on latest' })
    const answer = held(ticket)
    fireEvent.click(apply)
    await waitFor(() => expect(answer.succeed).toBeTruthy())
    view.unmount()
    expect(readKeptEdit(titleKept)?.text).toBe('Mine')
    await act(async () => answer.succeed!())
    expect(readKeptEdit(titleKept)).toBeNull()
  })

  it('or re-applying mine keeps what was typed since it was sent', async () => {
    refuse()
    const view = openPanel()
    const field = await titleField()
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    fireEvent.focus(field)
    type(field, 'Mine')
    fireEvent.keyDown(field, { key: 'Enter' })
    const apply = await screen.findByRole('button', { name: 'Re-apply on latest' })
    const answer = held(ticket)
    fireEvent.click(apply)
    await waitFor(() => expect(answer.succeed).toBeTruthy())
    view.unmount()
    keep(titleKept, 'Mine, and more', 'Mine')
    await act(async () => answer.succeed!())
    expect(readKeptEdit(titleKept)?.text).toBe('Mine, and more')
  })

  it('in the description Editor drops what was kept of it', async () => {
    refuse()
    openPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    type(await screen.findByRole('textbox', { name: 'Description' }), 'My text')
    await waitFor(() => expect(readKeptEdit(descriptionKept)?.text).toBe('My text'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('button', { name: 'Discard mine…' })
    fireEvent.click(screen.getByRole('button', { name: 'Discard my changes…' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard my changes and load the latest' }))
    await waitFor(() => expect(readKeptEdit(descriptionKept)).toBeNull())
  })

  it('drops the kept description, and leaves a title still on offer', async () => {
    refuse()
    keep(titleKept, 'Kept title', 'Saved title')
    openPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    type(await screen.findByRole('textbox', { name: 'Description' }), 'My text')
    await waitFor(() => expect(readKeptEdit(descriptionKept)?.text).toBe('My text'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await discardFromBanner()
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Description' })).toBeNull())
    expect(readKeptEdit(descriptionKept)).toBeNull()
    expect(readKeptEdit(titleKept)?.text).toBe('Kept title')
  })
})

describe('leaving the title field while its conflict is shown (the buttons decide)', () => {
  async function refused() {
    api.updateTicket.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'changed', { currentRevision: 2 }))
    api.getTicket.mockResolvedValueOnce(ticket).mockResolvedValue({ ...ticket, revisionNo: 2, title: 'Theirs' })
    const view = openPanel()
    const field = await titleField()
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    fireEvent.focus(field)
    type(field, 'Mine')
    fireEvent.keyDown(field, { key: 'Enter' })
    await screen.findByRole('button', { name: 'Re-apply on latest' })
    return { view, field }
  }
  const leave = (field: HTMLElement) => act(() => { field.focus(); field.blur() })

  it('sends nothing, and the closed panel leaves the text kept', async () => {
    const { view, field } = await refused()
    leave(field)
    expect(api.updateTicket).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(api.updateTicket).toHaveBeenCalledTimes(1)
    expect(readKeptEdit(titleKept)?.text).toBe('Mine')
  })

  it.each([['discarded', 'Theirs'], ['re-applied', 'Mine']])('saves as before once it is %s', async (answer, saved) => {
    const { field } = await refused()
    api.updateTicket.mockResolvedValue({ ...ticket, revisionNo: 3, title: saved })
    api.getTicket.mockResolvedValue({ ...ticket, revisionNo: answer === 'discarded' ? 2 : 3, title: saved })
    if (answer === 'discarded') {
      fireEvent.click(screen.getByRole('button', { name: 'Discard mine…' }))
      fireEvent.click(screen.getByRole('button', { name: 'Discard my changes and load the latest' }))
    } else fireEvent.click(screen.getByRole('button', { name: 'Re-apply on latest' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Re-apply on latest' })).toBeNull())
    await waitFor(() => expect(field.value).toBe(saved))
    api.updateTicket.mockClear()
    fireEvent.focus(field)
    type(field, 'Next')
    leave(field)
    await waitFor(() => expect(api.updateTicket).toHaveBeenCalledTimes(1))
    expect(api.updateTicket.mock.calls[0]?.[1]).toMatchObject({ title: 'Next', expectedRevision: answer === 'discarded' ? 2 : 3 })
  })
})

describe('the description being edited', () => {
  const section = (save = vi.fn()) => <DescriptionSection ticket={ticket} canEdit busy={false} save={save} conflict={null} clearConflict={() => undefined} />
  async function typeDescription(value: string) {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    type(await screen.findByRole('textbox', { name: 'Description' }), value)
    await waitFor(() => expect(readKeptEdit(descriptionKept)?.text).toBe(value))
  }

  it('keeps what was typed since it was sent, though that save answers after its box is gone', async () => {
    let answer: (saved: boolean) => void = () => undefined
    const save = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve }))
    const view = renderWithProviders(section(save), { route: '/' })
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    await typeDescription('Sent')
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Description' }), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(save).toHaveBeenCalled())
    view.unmount()
    keep(descriptionKept, 'Sent, and more', 'Saved text')
    await act(async () => answer(true))
    expect(readKeptEdit(descriptionKept)?.text).toBe('Sent, and more')
  })

  it('is dropped when the person leaves the page and chooses to discard it', async () => {
    const router = createMemoryRouter([{ path: '/', element: section() }, { path: '/other', element: <p>Other page</p> }])
    render(<QueryClientProvider client={new QueryClient()}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
    await waitFor(() => expect(api.me).toHaveBeenCalled())
    await typeDescription('Half written')
    await act(async () => { void router.navigate('/other') })
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await screen.findByText('Other page')
    expect(readKeptEdit(descriptionKept)).toBeNull()
  })
})

describe('a Ticket comment\'s kept edit in an archived Project (PFI-255)', () => {
  it('is only shown, to copy or discard', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'P', teamIds: [], archivedAt: '2026-12-01T00:00:00Z' }], channels: [], dms: [] })
    // As the server answers there: `canEdit` says nothing about the Project.
    api.getTicketComments.mockResolvedValue([{ id: 'c1', authorId: 'u0', authorName: 'Me', bodyMd: 'saved comment', createdAt: '2026-12-01T00:00:00Z', editedAt: null, version: 1, attachments: [], canEdit: true, canDelete: true }])
    keep(keptEditBase('u0', 'ticket-comment', 'c1'), 'Kept comment', 'saved comment')
    // Mounted with its Workspace in the address: the Project list is what says the Project is archived.
    renderWithProviders(<TicketPanel ticketId="t1" onClose={vi.fn()} onOpenTicket={vi.fn()} />, { route: '/w/w/projects/p/work', path: '/w/:workspaceId/projects/:projectId/work' })
    await waitFor(() => expect(offer()).toBeTruthy())
    await waitFor(() => expect(within(offer()!).getByRole('textbox')).toHaveProperty('value', 'Kept comment'))
    expect(within(offer()!).queryByRole('button', { name: 'Continue editing' })).toBeNull()
  })
})
