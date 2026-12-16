import { cleanup, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getKeptDraftText: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ConversationUnavailable } from './ConversationUnavailable'
import { forgetUnsent, noteUnsent } from '../../app/unsent'
import { renderWithProviders } from '../../test/renderWithProviders'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'ko-KR')
  api.getSpace.mockReturnValue(new Promise(() => undefined))
  api.getKeptDraftText.mockResolvedValue(null)
})
afterEach(() => {
  cleanup()
  forgetUnsent()
})

describe('a conversation that ended while typing (SI-05, M53)', () => {
  it('shows my unsent message read-only with 복사, and the way back', () => {
    noteUnsent('conversation:c1', 'message', '회의 자료 공유드립니다')
    noteUnsent('conversation:c2', 'message', '다른 대화')
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    expect(screen.getByRole('heading', { name: '대화를 열 수 없습니다' })).toBeTruthy()
    expect(screen.getByText(/이 대화에서 나가게 되어/)).toBeTruthy()
    const mine = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 메시지' })
    expect(mine.readOnly).toBe(true)
    expect(mine.value).toBe('회의 자료 공유드립니다')
    expect(screen.queryByDisplayValue('다른 대화')).toBeNull()
    expect(screen.getByRole('button', { name: '내가 쓴 메시지 복사' })).toBeTruthy()
    expect(screen.getByRole('link', { name: '채팅으로 돌아가기' })).toBeTruthy()
  })

  it('without unsent text it stays the plain notice', () => {
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('link', { name: '채팅으로 돌아가기' })).toBeTruthy()
  })

  it('after a reload (nothing in memory), offers my own draft from the server with 복사, and nothing else', async () => {
    api.getKeptDraftText.mockResolvedValue('새로고침 전에 쓰던 말')
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    const mine = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 메시지' })
    expect(mine.readOnly).toBe(true)
    expect(mine.value).toBe('새로고침 전에 쓰던 말')
    expect(screen.getByRole('button', { name: '내가 쓴 메시지 복사' })).toBeTruthy()
    expect(api.getKeptDraftText).toHaveBeenCalledWith('CHANNEL_COMPOSE', 'c1')
  })

  it('does not ask the server when the text is still in memory', async () => {
    noteUnsent('conversation:c1', 'message', '아직 메모리에')
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 메시지' }).value).toBe('아직 메모리에'))
    expect(api.getKeptDraftText).not.toHaveBeenCalled()
  })
})
