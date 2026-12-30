import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { useNavigate } from 'react-router'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Ticket, TicketTemplate } from '@penfii/contracts'
import { fixtureBoard } from './testFixtures'

const api = vi.hoisted(() => ({
  me: vi.fn(), getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), createTicket: vi.fn(), convertMarkdown: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(),
  listTicketTemplates: vi.fn(), getTicketTemplate: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
const transfers = vi.hoisted(() => ({ putFile: vi.fn() }))
vi.mock('../files/upload', () => transfers)

import { DetailPanelHost } from './testHost'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'

const PATH = '/w/w/projects/p/work'
const CREATE = `${PATH}?panel=ticket-new&newProject=p`

const template = (over: Partial<TicketTemplate> = {}): TicketTemplate => ({
  id: 't1', projectId: 'p', name: 'Bug report', summary: 'Steps and expected', title: '[Bug] ', descriptionMd: '## Steps', typeId: null, priority: 'HIGH', assigneeId: null,
  labelIds: [], estimate: null, isDefault: false, version: 1, createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', unavailable: [], ...over,
} as TicketTemplate)

/** Stands for whatever moves the open form to another Project: the address changes under it. */
function ToProject({ id }: { id: string }) {
  const navigate = useNavigate()
  return <button type="button" onClick={() => void navigate(`${PATH}?panel=ticket-new&newProject=${id}`)}>{`to ${id}`}</button>
}

function mount() {
  window.history.replaceState({}, '', PATH)
  return renderWithProviders(<><DetailPanelHost /><NoticeHost /><ToProject id="p" /><ToProject id="q" /></>, { route: CREATE, path: '/w/:workspaceId/projects/:projectId/work' })
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'Penfii App', teamIds: [] }, { id: 'q', name: 'Other', teamIds: [] }], channels: [], dms: [] })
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
})
beforeAll(async () => {
  await import('../markdown-editor/MarkdownEditor')
}, 60_000)

const titleBox = () => screen.findByRole<HTMLInputElement>('textbox', { name: /^Title/ })
const menuButton = () => screen.findByRole('button', { name: /^Ticket template/ })

/** A call that is answered when the test says. */
function held<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (reason: unknown) => void = () => undefined
  const promise = new Promise<T>((done, failed) => { resolve = done; reject = failed })
  return { promise, answer: (value: T) => act(async () => { resolve(value) }), refuse: (reason: unknown) => act(async () => { reject(reason) }) }
}

const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } })
const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create' }))

describe('a create that is on its way', () => {
  it('is sent once for two presses and for Ctrl+Enter', async () => {
    const answer = held<Ticket>()
    api.createTicket.mockReturnValue(answer.promise)
    mount()
    const title = await titleBox()
    type(title, 'first')
    const form = title.closest('form')!
    // Before the screen is drawn again, so that only the form's own guard can refuse the second.
    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })
    fireEvent.keyDown(title, { key: 'Enter', ctrlKey: true })
    expect(api.createTicket).toHaveBeenCalledTimes(1)
  })

  it('is not closed by Esc or Go back', async () => {
    api.createTicket.mockReturnValue(held<Ticket>().promise)
    mount()
    const title = await titleBox()
    type(title, 'first')
    create()
    fireEvent.keyDown(title, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(screen.getByRole('complementary', { name: 'Create ticket' })).toBeTruthy()
  })

  it('is tried again with the same key while nothing changed, and with a new one after an edit', async () => {
    api.createTicket.mockRejectedValue(new Error('lost'))
    mount()
    const title = await titleBox()
    type(title, 'first')
    const press = async () => {
      await act(async () => { create() })
      // It may have been made: not claimed either way, and what is safe is said.
      await screen.findByText(/we do not know whether it was done.*Pressing again unchanged does not do it twice/)
      expect(screen.queryByText(/Could not create the ticket/)).toBeNull()
      expect((await titleBox()).value).not.toBe('')
    }
    await press()
    await press()
    type(title, 'second')
    await press()
    const keys = api.createTicket.mock.calls.map((call) => call[2] as string)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })
})

describe('files on the way', () => {
  it('keep Create off until they are there', async () => {
    transfers.putFile.mockImplementation(() => ({ done: new Promise(() => undefined), abort: vi.fn() }))
    mount()
    const title = await titleBox()
    type(title, 'first')
    const zone = (await screen.findByRole('textbox', { name: 'Description' })).closest('.file-drop')!
    fireEvent.drop(zone, { dataTransfer: { types: ['Files'], files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } })
    await screen.findByText('a.txt')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create' }).disabled).toBe(true)
    fireEvent.keyDown(title, { key: 'Enter', ctrlKey: true })
    expect(api.createTicket).not.toHaveBeenCalled()
  })
})

describe('a template that arrives late', () => {
  it('as the chosen one, leaves what was typed while it was read', async () => {
    api.listTicketTemplates.mockResolvedValue([template()])
    const read = held<TicketTemplate>()
    api.getTicketTemplate.mockReturnValue(read.promise)
    mount()
    fireEvent.click(await menuButton())
    fireEvent.click(await screen.findByRole('option', { name: /Bug report/ }))
    type(await titleBox(), 'typed meanwhile')
    await read.answer(template())
    await screen.findByText("Applied the template 'Bug report'.")
    expect((await titleBox()).value).toBe('typed meanwhile')
  })
})

describe('a template that was chosen and then replaced by another choice while it was read', () => {
  const one = template({ id: 'one', name: 'One', title: '[One] ' })
  const two = template({ id: 'two', name: 'Two', title: '[Two] ' })

  /** Chooses "One", whose read is not answered yet. */
  async function chooseOne() {
    api.listTicketTemplates.mockResolvedValue([one, two])
    const read = held<TicketTemplate>()
    api.getTicketTemplate.mockImplementation((id: string) => (id === 'one' ? read.promise : Promise.resolve(two)))
    mount()
    await choose(/One/)
    return read
  }
  async function choose(name: string | RegExp) {
    fireEvent.click(await menuButton())
    const option = await screen.findByRole('option', { name })
    await act(async () => { fireEvent.click(option) })
  }

  it('does not come back over the other template', async () => {
    const read = await chooseOne()
    await choose(/Two/)
    await read.answer(one)
    expect((await titleBox()).value).toBe('[Two] ')
  })

  it('does not come back over "No template"', async () => {
    const read = await chooseOne()
    await choose('No template')
    await read.answer(one)
    expect((await titleBox()).value).toBe('')
  })

  it('that was deleted says nothing over the other template', async () => {
    const read = await chooseOne()
    await choose(/Two/)
    await read.refuse(new ApiError(404, 'not_found', 'gone'))
    expect(screen.getByText("Applied the template 'Two'.")).toBeTruthy()
    expect((await titleBox()).value).toBe('[Two] ')
  })
})

describe('the Project changed under the form', () => {
  it('keeps what was typed with its own Project', async () => {
    mount()
    type(await titleBox(), 'for p')
    fireEvent.click(screen.getByRole('button', { name: 'to q' }))
    await waitFor(async () => expect((await titleBox()).value).toBe(''))
    expect(await screen.findByText('Ticket draft kept')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'to p' }))
    await waitFor(async () => expect((await titleBox()).value).toBe('for p'))
  })
})
