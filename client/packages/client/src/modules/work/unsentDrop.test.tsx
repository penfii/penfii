import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { fixtureBoard, fixtureWorkflow, fixtureTicket } from './testFixtures'

// PFI-241: what is noted as unsent leaves only when exactly that text was saved, also after its box is gone; and a screen
// that shows none of it is not drawn again while somebody types.
const api = vi.hoisted(() => ({
  me: vi.fn(), getTicket: vi.fn(), updateTicket: vi.fn(), createTicketComment: vi.fn(), getTicketComments: vi.fn(), getProjectBoard: vi.fn(),
  getProjectWorkflow: vi.fn(), getSpace: vi.fn(), getProjectMembers: vi.fn(), getProjectTicketTypes: vi.fn(), getTicketChildren: vi.fn(),
  getProjectLabels: vi.fn(), getTicketDependencies: vi.fn(), getProjectPlanning: vi.fn(), getTicketActivity: vi.fn(), getTicketReferences: vi.fn(),
  getFavorites: vi.fn(), getLater: vi.fn(), getProjectPins: vi.fn(), serverInfo: vi.fn(), getDocTemplates: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))
// Called once by each drawing of the Ticket panel and of the Planning page: their call counts are the render counts.
const drawn = vi.hoisted(() => ({ panel: vi.fn(), planning: vi.fn() }))
vi.mock('../recent/useRecordVisit', () => ({ useRecordVisit: drawn.panel }))
vi.mock('./live', () => ({ useProjectLive: drawn.planning }))

import { forgetUnsent, noteUnsent, unsentTexts } from '../../app/unsent'
import { renderWithProviders } from '../../test/renderWithProviders'
import { PlanningPage } from './PlanningPage'
import { TicketPanel } from './TicketPanel'

const ticket = fixtureTicket({ id: 't1', projectId: 'p', revisionNo: 1 })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  forgetUnsent()
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.com' })
  api.getTicket.mockResolvedValue(ticket)
  api.getProjectBoard.mockResolvedValue(fixtureBoard([ticket]))
  api.getProjectWorkflow.mockResolvedValue(fixtureWorkflow())
  api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p', name: 'P', teamIds: [] }], channels: [], dms: [] })
  api.getTicketComments.mockResolvedValue([])
  api.getProjectMembers.mockResolvedValue([])
  api.getProjectTicketTypes.mockResolvedValue([])
  api.getTicketChildren.mockResolvedValue([])
  api.getProjectLabels.mockResolvedValue([])
  api.getTicketDependencies.mockResolvedValue({ ticketId: 't1', blockedBy: [], blocks: [], related: [], canEdit: true, canWaive: false })
  api.getTicketActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.getTicketReferences.mockResolvedValue({ items: [], nextCursor: null })
  api.getFavorites.mockResolvedValue([])
  api.getLater.mockResolvedValue([])
  api.getProjectPins.mockResolvedValue({ canManage: false, pins: [] })
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getDocTemplates.mockResolvedValue([])
  api.getProjectPlanning.mockResolvedValue({
    canManage: true,
    milestones: [],
    sprints: [{ id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'PLANNED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }],
  })
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

const openPanel = () => renderWithProviders(<TicketPanel ticketId="t1" onClose={vi.fn()} onOpenTicket={vi.fn()} />, { route: '/w/w/projects/p/work' })

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })

/** Each box of a Ticket: written in, then sent. */
const BOXES = [
  ['comment', async () => {
    type(await screen.findByRole('textbox', { name: 'Write a comment' }), 'typed text')
    fireEvent.click(screen.getByRole('button', { name: 'Comment' }))
  }],
  ['title', async () => {
    const field = await screen.findByRole('textbox', { name: 'Title' })
    fireEvent.focus(field)
    type(field, 'typed text')
    fireEvent.keyDown(field, { key: 'Enter' })
  }],
  ['description', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Edit description' }))
    type(await screen.findByRole('textbox', { name: 'Description' }), 'typed text')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  }],
] as const

const OUTCOMES = [
  ['succeeds', 'gone', false],
  ['succeeds after something else was typed', 'stays', true],
  ['is refused', 'stays', false],
  ['gets no answer', 'stays', false],
] as const

describe.each(BOXES)('the %s of a Ticket, its box gone while it is sent', (part, send) => {
  it.each(OUTCOMES)('%s: what was typed %s', async (outcome, kept, typedSince) => {
    const answer: { succeed?: () => void; fail?: (cause: Error) => void } = {}
    const held = (value: unknown) => () => new Promise((resolve, reject) => {
      answer.succeed = () => resolve(value)
      answer.fail = reject
    })
    api.createTicketComment.mockImplementation(held({ id: 'c1' }))
    api.updateTicket.mockImplementation(held(ticket))
    const view = openPanel()
    await send()
    await waitFor(() => expect(answer.succeed).toBeTruthy())
    view.unmount()
    const noted = () => unsentTexts('ticket:t1').filter((entry) => entry.part === part).map((entry) => entry.text)
    expect(noted()).toEqual(['typed text'])
    if (typedSince) noteUnsent('ticket:t1', part, 'typed since')
    await act(async () => {
      if (outcome.startsWith('succeeds')) answer.succeed!()
      else answer.fail!(outcome === 'is refused' ? new ApiError(404, 'not_found', 'gone') : new TypeError('Failed to fetch'))
    })
    expect(noted()).toEqual(kept === 'gone' ? [] : [typedSince ? 'typed since' : 'typed text'])
  })
})

/** The count of drawings once whatever is being read has arrived. */
async function settled(count: ReturnType<typeof vi.fn>): Promise<number> {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  return count.mock.calls.length
}

describe('typing does not draw again what shows no unsent text', () => {
  it.each([
    ['comment', 'Write a comment'],
    ['title', 'Title'],
  ])('the Ticket panel, typing its %s', async (part, name) => {
    openPanel()
    const field = await screen.findByRole('textbox', { name })
    fireEvent.focus(field)
    type(field, 'a')
    const before = await settled(drawn.panel)
    type(field, 'ab')
    type(field, 'abc')
    expect(unsentTexts('ticket:t1').find((entry) => entry.part === part)?.text).toBe('abc')
    expect(drawn.panel.mock.calls.length).toBe(before)
  })

  it('the Planning page, typing a goal', async () => {
    renderWithProviders(<PlanningPage projectId="p" workspaceId="w" />, { route: '/' })
    fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
    const box = await waitFor(() => { const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea'); expect(found).toBeTruthy(); return found! })
    type(box, 'a')
    const before = await settled(drawn.planning)
    type(box, 'ab')
    type(box, 'abc')
    expect(document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')?.value).toBe('abc')
    expect(drawn.planning.mock.calls.length).toBe(before)
  })
})
