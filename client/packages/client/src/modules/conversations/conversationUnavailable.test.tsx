import { act, cleanup, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), getKeptDraftText: vi.fn(), me: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ConversationUnavailable } from './ConversationUnavailable'
import { MessageUnavailable } from './MessageUnavailable'
import { forgetUnsent, noteUnsent } from '../../app/unsent'
import { renderWithProviders } from '../../test/renderWithProviders'
import { claimTab } from '../../app/tabDrafts'
import { unsavedKey, writeUnsaved } from './unsavedCopy'
import { outboundTarget, useOutboundMessage } from './useOutboundMessage'
import { clearSessionMemory } from '../../app/sessionMemory'

beforeEach(() => {
  api.me.mockReturnValue(new Promise(() => undefined))
  localStorage.setItem('penfii.locale', 'ko-KR')
  api.getSpace.mockReturnValue(new Promise(() => undefined))
  api.getKeptDraftText.mockResolvedValue(null)
})
afterEach(() => {
  cleanup()
  forgetUnsent()
  clearSessionMemory()
  localStorage.clear()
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

  it('also shows the messages that failed to send here, in the channel and in a thread', async () => {
    // As after a restore that took the channel away while a send was waiting to be tried again.
    for (const [root, text] of [[null, '보내지 못한 글'], ['r1', '보내지 못한 답글']] as const) {
      const { result, unmount } = renderHook(() => useOutboundMessage(outboundTarget('me', 'w', 'c1', root)))
      await act(async () => { await result.current.submit(text, { fileIds: [], replyToId: null }, () => Promise.reject(new TypeError('no answer'))) })
      unmount()
    }
    noteUnsent('conversation:c1', 'message', '쓰던 글')
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    const shown = screen.getAllByRole<HTMLTextAreaElement>('textbox').map((box) => box.value)
    expect(shown).toEqual(['보내지 못한 글', '보내지 못한 답글', '쓰던 글'])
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

  it('after a reload, shows the text this tab could not save before anything the server holds (PFI-258)', async () => {
    await claimTab()
    writeUnsaved(unsavedKey('me', 'CHANNEL_COMPOSE', 'c1'), { generation: 'g', version: null, body: '저장하지 못한 말' })
    api.me.mockResolvedValue({ id: 'me' })
    api.getKeptDraftText.mockResolvedValue('서버의 옛 말')
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    expect((await screen.findByDisplayValue<HTMLTextAreaElement>('저장하지 못한 말')).readOnly).toBe(true)
  })

  it('does not ask the server when the text is still in memory', async () => {
    noteUnsent('conversation:c1', 'message', '아직 메모리에')
    renderWithProviders(<ConversationUnavailable workspaceId="w" conversationId="c1" />, { route: '/w/w/chat/c1' })
    await waitFor(() => expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: '내가 쓴 메시지' }).value).toBe('아직 메모리에'))
    expect(api.getKeptDraftText).not.toHaveBeenCalled()
  })
})

describe('a link to a message that cannot be opened (PFI-158)', () => {
  it('says so once, with no reason, and leads back to Chat only', () => {
    noteUnsent('conversation:c1', 'message', '쓰던 말')
    renderWithProviders(<ConversationUnavailable workspaceId="w" projectId="p" conversationId="c1" forMessage />, { route: '/w/w/c/c1?message=m1' })
    expect(screen.getByRole('heading', { name: '메시지를 열 수 없습니다.' })).toBeTruthy()
    expect(screen.getByText('링크가 유효하지 않거나 접근 권한이 없습니다.')).toBeTruthy()
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute('href')).toBe('/w/w/chat')
    expect(links[0]?.textContent).toBe('채팅으로 돌아가기')
  })

  it('is the same screen where the workspace itself is closed', () => {
    renderWithProviders(<MessageUnavailable chatHref="/" />, { route: '/w/x?message=m1' })
    expect(screen.getByRole('heading', { name: '메시지를 열 수 없습니다.' })).toBeTruthy()
  })
})
