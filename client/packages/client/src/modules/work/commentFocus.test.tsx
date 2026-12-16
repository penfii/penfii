import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  getTicketComments: vi.fn(),
  createTicketComment: vi.fn(),
  createFile: vi.fn(),
  deleteFile: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { CommentComposer } from './CommentsTab'
import { renderWithProviders } from '../../test/renderWithProviders'

const frames = (n: number) => act(async () => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)))
})

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Alice' })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

// The WebKit end-to-end run typed a new ticket title into the comment box: the composer's late focus took the caret
// from the title field the person had already clicked.
describe('Comment box focus when a ticket opens', () => {
  // KB-PANEL: the box sits at the end of the panel; taking the focus there skipped the whole ticket for a keyboard and
  // a screen reader, and a mouse user's typing landed in it. The panel's heading takes the focus instead.
  it('does not take the focus when the ticket opens', async () => {
    renderWithProviders(<CommentComposer ticketId="t1" workspaceId="w1" />)
    const box = await screen.findByRole('textbox', { name: 'Write a comment' })
    await frames(5)
    expect(box.contains(document.activeElement)).toBe(false)
  })

  it('leaves the focus where the person put it before the comment box was drawn', async () => {
    renderWithProviders(
      <>
        <input aria-label="Title" />
        <CommentComposer ticketId="t1" workspaceId="w1" />
      </>,
    )
    const title = screen.getByRole('textbox', { name: 'Title' })
    title.focus()
    await frames(5)
    await screen.findByRole('textbox', { name: 'Write a comment' })
    await frames(5)
    expect(document.activeElement).toBe(title)
  })
})
