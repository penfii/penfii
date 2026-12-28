import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn().mockResolvedValue({ id: 'u1' }), getDocComments: vi.fn(), searchDirectory: vi.fn(), resolveReferences: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocComments } from './DocComments'
// The text of a comment is drawn by a part that loads on first use: loaded here, so that the wait below is not for that.
import '../../markdown/MarkdownView'
import { renderWithProviders } from '../../test/renderWithProviders'

const comment = (n: number) => ({ id: `c${n}`, authorId: 'u1', authorName: 'Mina', createdAt: '2026-10-20T00:00:00Z', editedAt: null,
  version: 1, bodyMd: `comment number ${n}`, attachments: [] })
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => comment(from + i))

describe('a page with more comments than one answer holds', () => {
  beforeEach(() => {
    // The server's order: oldest first, the rest behind a cursor.
    api.getDocComments.mockImplementation(async (_doc: string, cursor?: string) => cursor === 'p2'
      ? { items: range(101, 120), nextCursor: null }
      : { items: range(1, 100), nextCursor: 'p2' })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.resolveReferences.mockResolvedValue([])
  })
  afterEach(() => { cleanup(); vi.clearAllMocks() })

  it('shows the newest comments and counts all of them', async () => {
    renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />)
    expect(await screen.findByText('comment number 120')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2 }).textContent).toContain('120')
    expect(api.getDocComments).toHaveBeenCalledWith('d', 'p2')
  })

  it('brings a linked comment from a later page into view', async () => {
    const reveal = vi.fn()
    Element.prototype.scrollIntoView = reveal
    renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} />, { route: '/w/w/docs?doc=d&comment=c115' })
    await waitFor(() => expect(reveal.mock.contexts.some((el) => (el as Element).getAttribute('data-comment-id') === 'c115')).toBe(true))
  })
})
