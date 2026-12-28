import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { fixtureBoard, fixtureTicket } from './testFixtures'

const api = vi.hoisted(() => ({
  me: vi.fn(), getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), createTicket: vi.fn(), convertMarkdown: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(),
  listTicketTemplates: vi.fn(), getTicketTemplate: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
vi.mock('../files/upload', () => ({ putFile: () => ({ done: Promise.resolve({ state: 'AVAILABLE', mime: 'text/plain' }), abort: () => undefined }) }))

import { DetailPanelHost } from './testHost'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'

const PATH = '/w/w/projects/p/work'
const CREATE = `${PATH}?panel=ticket-new&newProject=p`

/** A data router, as the app has: only with one can a navigation be held and asked about. */
function mount() {
  window.history.replaceState({}, '', PATH)
  const router = createMemoryRouter([
    { path: '/w/:workspaceId/projects/:projectId/work', element: <><DetailPanelHost /><NoticeHost /></> },
    { path: '/elsewhere', element: <p>elsewhere</p> },
  ], { initialEntries: [CREATE] })
  renderWithProviders(<RouterProvider router={router} />)
  return router
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }], channels: [], dms: [] })
  api.getProjectLabels.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([{ userId: 'u1', displayName: 'John Park' }])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getTicketChildren.mockResolvedValue([])
  api.getProjectViews.mockResolvedValue([])
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.getProjectPlanning.mockResolvedValue({ canManage: false, sprints: [], milestones: [] })
  api.getProjectBoard.mockResolvedValue(fixtureBoard([]))
  api.listTicketTemplates.mockResolvedValue([])
  api.createFile.mockResolvedValue({ id: 'f1' })
  api.deleteFile.mockResolvedValue(undefined)
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
})
afterEach(async () => {
  cleanup()
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  act(() => dismissNotice())
  vi.restoreAllMocks()
})
beforeAll(async () => {
  await import('../markdown-editor/MarkdownEditor')
}, 60_000)

const titleBox = () => screen.findByRole<HTMLInputElement>('textbox', { name: /^Title/ })
const panel = () => screen.queryByRole('complementary', { name: 'Create ticket' })
const goBack = () => fireEvent.click(screen.getByRole('button', { name: 'Go back' }))

async function attach() {
  fireEvent.change(await titleBox(), { target: { value: 'With a file' } })
  const zone = (await screen.findByRole('textbox', { name: 'Description' })).closest('.file-drop')!
  fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } })
  await screen.findByText('a.txt')
}
/** Whether the browser would be asked to confirm leaving the page. */
const asksOnUnload = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))

describe('leaving the create form', () => {
  it('asks the browser before the page goes only while a file is attached', async () => {
    mount()
    await titleBox()
    expect(asksOnUnload()).toBe(false)
    await attach()
    expect(asksOnUnload()).toBe(true)
  })

  it('holds a navigation that would lose an attached file until the person says so', async () => {
    const router = mount()
    await attach()
    await act(async () => { await router.navigate('/elsewhere') })
    let dialog = await screen.findByRole('dialog', { name: 'Attachments are not kept' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep writing' }))
    expect(router.state.location.pathname).toBe(PATH)
    expect((await titleBox()).value).toBe('With a file')
    await act(async () => { await router.navigate('/elsewhere') })
    dialog = await screen.findByRole('dialog', { name: 'Attachments are not kept' })
    await act(async () => { fireEvent.click(within(dialog.querySelector<HTMLElement>('.dialog-actions')!).getByRole('button', { name: 'Close' })) })
    await waitFor(() => expect(router.state.location.pathname).toBe('/elsewhere'))
  })

  it('says so and asks before closing when the browser cannot keep the draft', async () => {
    const set = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.includes('ticket')) throw new DOMException('full', 'QuotaExceededError')
      set.call(this, key, value)
    })
    mount()
    fireEvent.change(await titleBox(), { target: { value: 'Nowhere to keep' } })
    expect(await screen.findByText(/This browser cannot keep the draft\./)).toBeTruthy()
    goBack()
    const dialog = await screen.findByRole('dialog', { name: 'The draft cannot be kept' })
    expect(panel()).toBeTruthy()
    fireEvent.click(within(dialog.querySelector<HTMLElement>('.dialog-actions')!).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(panel()).toBeNull())
  })
})

describe('what the create form does with the answer', () => {
  it('keeps the kind and the priority for the next Ticket, not the title', async () => {
    api.createTicket.mockResolvedValue(fixtureTicket({ id: 'new', key: 'PFI-009', title: 'first' }))
    mount()
    fireEvent.change(await titleBox(), { target: { value: 'first' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Priority' }), { target: { value: 'HIGH' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Create another/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })) })
    expect(await screen.findByText(/PFI-009/, { selector: '.create-result' })).toBeTruthy()
    expect((await titleBox()).value).toBe('')
    expect((screen.getByRole('combobox', { name: 'Priority' }) as HTMLSelectElement).value).toBe('HIGH')
    fireEvent.change(await titleBox(), { target: { value: 'second' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })) })
    expect(api.createTicket.mock.calls[1]![1]).toMatchObject({ title: 'second', priority: 'HIGH' })
  })

  it('says that text from a Doc was taken out when the Project\'s audience is wider', async () => {
    api.createTicket.mockRejectedValue(new ApiError(409, 'audience_wider', 'wider'))
    mount()
    fireEvent.change(await titleBox(), { target: { value: 'first' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByText(/The text from the Doc cannot go into this Project/)).toBeTruthy()
    expect((await titleBox()).value).toBe('first')
  })
})
