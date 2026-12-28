import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  me: vi.fn(), getDocComments: vi.fn(), getTicketComments: vi.fn(), editDocComment: vi.fn(), editTicketComment: vi.fn(),
  searchDirectory: vi.fn(), resolveReferences: vi.fn(), listPeople: vi.fn(), getSpace: vi.fn(), serverInfo: vi.fn(),
}))
vi.mock('../api', () => ({ api }))

import { DocComments } from '../modules/docs/DocComments'
import { CommentList } from '../modules/work/CommentsTab'
import { renderWithProviders } from '../test/renderWithProviders'

const at = '2026-12-01T00:00:00Z'
const comment = (authorId: string) => ({ id: 'c1', authorId, authorName: 'Mina', bodyMd: 'saved comment', createdAt: at, editedAt: null, version: 1, attachments: [], canEdit: true, canDelete: true })
let archive: (value: boolean) => void = () => undefined

function Page({ show }: { show: (projectArchived: boolean) => ReactNode }) {
  const [archived, setArchived] = useState(false)
  archive = setArchived
  return <>{show(archived)}</>
}

const doc = (canManage: boolean) => (projectArchived: boolean) =>
  <DocComments workspaceId="w" docId="d" userId="u1" canManage={canManage} refreshTick={0} projectArchived={projectArchived} />
const ticket = (projectArchived: boolean) => <CommentList ticketId="t" workspaceId="w" projectArchived={projectArchived} />

const menu = () => row()?.querySelector<HTMLElement>('[data-edit-comment]') ?? null
const button = (name: string) => screen.queryByRole('button', { name })
const above = { ...comment('u3'), id: 'c0', bodyMd: 'an earlier one', canEdit: false, canDelete: false }
const row = () => document.querySelector<HTMLElement>('[data-comment-id="c1"]')!

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Mina' })
  api.searchDirectory.mockResolvedValue({ results: [] })
  api.resolveReferences.mockResolvedValue([])
  api.listPeople.mockResolvedValue([])
  api.serverInfo.mockResolvedValue({ limits: {} })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
})
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks() })

describe('a comment\'s Edit and Delete in an archived Project (PFI-255)', () => {
  it.each([['own comment', 'u1', false], ['as a manager of the page', 'u2', true]] as const)('a Doc comment has no menu, and has it again after un-archiving: %s', async (_name, author, canManage) => {
    api.getDocComments.mockResolvedValue({ items: [above, comment(author)], nextCursor: null })
    renderWithProviders(<Page show={doc(canManage)} />)
    await screen.findByText('saved comment')
    menu()!.focus()
    act(() => archive(true))
    expect(menu()).toBeNull()
    expect(row().querySelector('.comment-actions')).toBeNull()
    expect(document.activeElement).toBe(row())
    act(() => archive(false))
    expect(menu()).not.toBeNull()
  })

  it.each(['u1', 'u2'])('a Ticket comment of %s has neither button, and both again after un-archiving', async (author) => {
    api.getTicketComments.mockResolvedValue([above, comment(author)])
    renderWithProviders(<Page show={ticket} />)
    await screen.findByText('saved comment')
    button('Delete')!.focus()
    act(() => archive(true))
    expect([button('Edit'), button('Delete'), row().querySelector('.comment-actions')]).toEqual([null, null, null])
    expect(document.activeElement).toBe(row())
    act(() => archive(false))
    expect([button('Edit') !== null, button('Delete') !== null]).toEqual([true, true])
  })

  const refusal = () => Promise.reject(new ApiError(409, 'project_archived', 'archived'))
  const open = {
    doc: async () => {
      fireEvent.click(menu()!)
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    },
    ticket: async () => { fireEvent.click(button('Edit')!) },
  }

  it.each(['doc', 'ticket'] as const)('a %s comment being edited as the Project is archived keeps its text, says why it was refused and keeps the focus on Cancel', async (kind) => {
    api.getDocComments.mockResolvedValue({ items: [above, comment('u1')], nextCursor: null })
    api.getTicketComments.mockResolvedValue([above, comment('u1')])
    api.editDocComment.mockImplementation(refusal)
    api.editTicketComment.mockImplementation(refusal)
    renderWithProviders(<Page show={kind === 'doc' ? doc(false) : ticket} />)
    await screen.findByText('saved comment')
    await open[kind]()
    const box = () => (kind === 'doc' ? screen.queryByRole('textbox', { name: 'Edit' }) : document.querySelector('.comment-edit textarea')) as HTMLTextAreaElement
    await waitFor(() => expect(box()).toBeTruthy())
    fireEvent.change(box(), { target: { value: 'typed before' } })
    act(() => archive(true))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/archived/i)
    expect(box().value).toBe('typed before')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(document.activeElement).toBe(row()))
  })
})
