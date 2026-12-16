import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn().mockResolvedValue({ id: 'u1' }), getDocComments: vi.fn(), searchDirectory: vi.fn(), resolveReferences: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocComments } from './DocComments'
import { renderWithProviders } from '../../test/renderWithProviders'

const comment = { id: 'c1', authorId: 'u2', authorName: 'Mina', createdAt: '2026-10-20T00:00:00Z', editedAt: null, version: 1, bodyMd: 'do this', attachments: [] }

describe('Create ticket in a Doc comment\'s menu (PFI-105)', () => {
  beforeEach(() => {
    api.getDocComments.mockResolvedValue({ items: [comment], nextCursor: null })
    api.searchDirectory.mockResolvedValue({ results: [] })
    api.resolveReferences.mockResolvedValue([])
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('is offered to a reader who may neither edit nor delete the comment, and hands over that comment', async () => {
    const onMakeTicket = vi.fn()
    renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u1" canManage={false} refreshTick={0} onMakeTicket={onMakeTicket} />)
    fireEvent.click(await screen.findByRole('button', { name: /님의 댓글 더보기/ }))
    expect(screen.queryByRole('menuitem', { name: '수정' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: '삭제' })).toBeNull()
    fireEvent.click(await screen.findByRole('menuitem', { name: '티켓 만들기' }))
    expect(onMakeTicket).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1', bodyMd: 'do this' }))
  })

  it('is reachable with the keyboard: the menu opens on Enter and moves with the arrow keys', async () => {
    renderWithProviders(<DocComments workspaceId="w" docId="d" userId="u2" canManage={false} refreshTick={0} onMakeTicket={() => undefined} />)
    const button = await screen.findByRole('button', { name: /님의 댓글 더보기/ })
    fireEvent.click(button)
    const items = await screen.findAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual(['티켓 만들기', '수정', '삭제'])
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(items[1]!, { key: 'Escape' })
    expect(document.activeElement).toBe(button)
  })
})
