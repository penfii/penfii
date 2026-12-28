import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { TicketTemplate } from '@penfii/contracts'
import { ownDraft } from '../../app/tabDrafts'
import { fixtureBoard } from './testFixtures'
import { ticketDraftKey, writeTicketDraft, type TicketDraft } from './ticketDraft'

const api = vi.hoisted(() => ({
  me: vi.fn(), getProjectBoard: vi.fn(), getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), getSpace: vi.fn(), getTicket: vi.fn(), getTicketChildren: vi.fn(), getProjectLabels: vi.fn(),
  getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getProjectViews: vi.fn(), getProjectPlanning: vi.fn(), createTicket: vi.fn(), convertMarkdown: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(),
  listTicketTemplates: vi.fn(), getTicketTemplate: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
vi.mock('../files/upload', () => ({ putFile: vi.fn() }))

import { DetailPanelHost } from './testHost'
import { NoticeHost, dismissNotice } from '../../design/notices'
import { renderWithProviders } from '../../test/renderWithProviders'

const PATH = '/w/w/projects/p/work'
const CREATE = `${PATH}?panel=ticket-new&newProject=p`

const template = (over: Partial<TicketTemplate> = {}): TicketTemplate => ({
  id: 't1', projectId: 'p', name: 'Bug report', summary: 'Steps and expected', title: '[Bug] ', descriptionMd: '## Steps', typeId: null, priority: 'HIGH', assigneeId: null,
  labelIds: [], estimate: null, isDefault: false, version: 1, createdBy: 'u1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', unavailable: [], ...over,
} as TicketTemplate)

function mount() {
  window.history.replaceState({}, '', PATH)
  return renderWithProviders(<><DetailPanelHost /><NoticeHost /></>, { route: CREATE, path: '/w/:workspaceId/projects/:projectId/work' })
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

function mountAsking(templateId: string) {
  window.history.replaceState({}, '', PATH)
  return renderWithProviders(<><DetailPanelHost /><NoticeHost /></>, { route: `${CREATE}&newTemplate=${templateId}`, path: '/w/:workspaceId/projects/:projectId/work' })
}

describe('the create form opened from Quick jump with a template (PFI-150)', () => {
  it('starts from the template that was asked for, in the default one\'s place', async () => {
    api.listTicketTemplates.mockResolvedValue([template({ id: 'dflt', name: 'Plain', title: '[Plain] ', isDefault: true }), template({ id: 'asked', name: 'Bug report', title: '[Bug] ' })])
    mountAsking('asked')
    expect(await screen.findByText("Applied the template 'Bug report'.")).toBeTruthy()
    expect((await titleBox()).value).toBe('[Bug] ')
    expect(screen.queryByText(/Applied the default template/)).toBeNull()
  })

  it('falls back to the default template when the one asked for is gone', async () => {
    api.listTicketTemplates.mockResolvedValue([template({ id: 'dflt', name: 'Plain', title: '[Plain] ', isDefault: true })])
    mountAsking('deleted')
    expect(await screen.findByText("Applied the default template 'Plain'.")).toBeTruthy()
  })
})

describe('the ticket template menu of the create form', () => {
  it('is not there when the Project has no template', async () => {
    mount()
    await titleBox()
    expect(screen.queryByRole('button', { name: /^Ticket template/ })).toBeNull()
  })

  it('previews an item, applies it to the fields nobody edited, and never to a typed one', async () => {
    api.listTicketTemplates.mockResolvedValue([template()])
    api.getTicketTemplate.mockResolvedValue(template())
    mount()
    const title = await titleBox()
    fireEvent.change(title, { target: { value: 'My own title' } })
    fireEvent.click(await menuButton())
    const option = await screen.findByRole('option', { name: /Bug report/ })
    fireEvent.mouseEnter(option)
    expect(await screen.findByRole('region', { name: 'Template preview' })).toBeTruthy()
    fireEvent.click(option)
    expect(await screen.findByText("Applied the template 'Bug report'.")).toBeTruthy()
    expect((await titleBox()).value).toBe('My own title')
    expect((screen.getByRole('combobox', { name: 'Priority' }) as HTMLSelectElement).value).toBe('HIGH')
  })

  it('takes back only what the template filled when "No template" is chosen', async () => {
    api.listTicketTemplates.mockResolvedValue([template()])
    api.getTicketTemplate.mockResolvedValue(template())
    mount()
    fireEvent.click(await menuButton())
    fireEvent.click(await screen.findByRole('option', { name: /Bug report/ }))
    await waitFor(async () => expect((await titleBox()).value).toBe('[Bug] '))
    fireEvent.click(await menuButton())
    fireEvent.click(await screen.findByRole('option', { name: 'No template' }))
    await waitFor(async () => expect((await titleBox()).value).toBe(''))
    expect((screen.getByRole('combobox', { name: 'Priority' }) as HTMLSelectElement).value).toBe('')
  })

  it('applies the default template once to a fresh form, and says so', async () => {
    api.listTicketTemplates.mockResolvedValue([template({ isDefault: true })])
    mount()
    expect(await screen.findByText("Applied the default template 'Bug report'.")).toBeTruthy()
    expect((await titleBox()).value).toBe('[Bug] ')
    expect(api.getTicketTemplate).not.toHaveBeenCalled()
  })

  it('does not apply the default over a kept draft: it comes back as it was left', async () => {
    const key = ticketDraftKey('u1', 'w', 'p', {})
    const kept: TicketDraft = { title: 'Kept title', descriptionMd: '', kind: 'TASK', parentId: null, channelId: null, assigneeId: null, priority: null, dueOn: null, typeId: null, labelIds: [], estimate: '', templateId: null, templateName: null, templateFilled: [], templateTouched: ['title'], hadAttachments: false, updatedAt: Date.now() - 60_000 }
    writeTicketDraft(key, kept)
    api.listTicketTemplates.mockResolvedValue([template({ isDefault: true })])
    mount()
    await waitFor(async () => expect((await titleBox()).value).toBe('Kept title'))
    await waitFor(() => expect(api.listTicketTemplates).toHaveBeenCalled())
    expect(screen.queryByText(/Applied the default template/)).toBeNull()
  })

  it('counts what could not be put in and names a single-choice group, without naming anyone', async () => {
    const unavailable = [{ field: 'labelIds', code: 'label_group_single', labelIds: ['a', 'b'], groupName: 'Customer' }, { field: 'assigneeId', code: 'assignee_unavailable' }] as TicketTemplate['unavailable']
    const crowded = template({ labelIds: ['a', 'b'], assigneeId: 'u9', unavailable })
    api.listTicketTemplates.mockResolvedValue([crowded])
    api.getTicketTemplate.mockResolvedValue(crowded)
    mount()
    fireEvent.click(await menuButton())
    fireEvent.click(await screen.findByRole('option', { name: /Bug report/ }))
    expect(await screen.findByText('2 template value(s) could not be put in')).toBeTruthy()
    expect(screen.getByText("The group 'Customer' allows only one, so 2 label(s) were left out.")).toBeTruthy()
  })

  it('says a template was deleted when it is gone by the time it is chosen', async () => {
    api.listTicketTemplates.mockResolvedValue([template()])
    api.getTicketTemplate.mockRejectedValue(new ApiError(404, 'not_found', 'gone'))
    mount()
    fireEvent.click(await menuButton())
    fireEvent.click(await screen.findByRole('option', { name: /Bug report/ }))
    expect(await screen.findByText("The template 'Bug report' was deleted, so it was not applied. The list was reloaded.")).toBeTruthy()
    expect((await titleBox()).value).toBe('')
  })

  it('keeps a typed description and appends the template format on request', async () => {
    api.listTicketTemplates.mockResolvedValue([template()])
    api.getTicketTemplate.mockResolvedValue(template())
    mount()
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })
    fireEvent.change(body, { target: { value: 'what I wrote' } })
    fireEvent.click(await menuButton())
    fireEvent.click(await screen.findByRole('option', { name: /Bug report/ }))
    expect(await screen.findByText(/Kept the description you typed/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add the template format below' }))
    await waitFor(async () => expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Description' })).value).toBe('what I wrote\n\n## Steps'))
  })

  it('shows an error with a retry when the list fails, and the form still works', async () => {
    api.listTicketTemplates.mockRejectedValueOnce(new Error('down')).mockResolvedValue([])
    mount()
    expect(await screen.findByText(/Could not load the templates/)).toBeTruthy()
    expect(await titleBox()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText(/Could not load the templates/)).toBeNull())
  })
})

describe('a default template that arrives after the person typed', () => {
  /** Opens the form with the template list still being read. */
  function late() {
    let arrive: (value: TicketTemplate[]) => void = () => undefined
    api.listTicketTemplates.mockReturnValue(new Promise<TicketTemplate[]>((resolve) => { arrive = resolve }))
    mount()
    return () => act(async () => { arrive([template({ isDefault: true })]) })
  }
  const close = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Create ticket' })).toBeNull())
  }
  const stored = () => JSON.parse(ownDraft(ticketDraftKey('u1', 'w', 'p', {})) ?? 'null') as { title: string; priority: string | null } | null

  it('fills only what is untouched, and what was typed is still the person\'s to keep', async () => {
    const arrive = late()
    fireEvent.change(await titleBox(), { target: { value: 'typed before it' } })
    await arrive()
    await screen.findByText("Applied the default template 'Bug report'.")
    expect((await titleBox()).value).toBe('typed before it')
    expect((screen.getByRole('combobox', { name: 'Priority' }) as HTMLSelectElement).value).toBe('HIGH')
    await close()
    expect(stored()).toMatchObject({ title: 'typed before it', priority: 'HIGH' })
    expect(await screen.findByText('Ticket draft kept')).toBeTruthy()
  })

  it('on a form nobody typed in, is where the form starts: closing keeps nothing', async () => {
    const arrive = late()
    await titleBox()
    await arrive()
    await screen.findByText("Applied the default template 'Bug report'.")
    await close()
    expect(stored()).toBeNull()
    expect(screen.queryByText('Ticket draft kept')).toBeNull()
  })
})
