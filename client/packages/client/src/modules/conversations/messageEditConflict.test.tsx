import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Message } from '@penfii/contracts'

const api = vi.hoisted(() => ({ editMessage: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { MessageRow } from './MessageRow'

const OLD = 'AAAAAMRE46Kjovn2234SRquv3Cc'
const NEW = 'AAAAAGmAqKRmQBcWmXLv2OrY04g'

Element.prototype.scrollIntoView = () => undefined

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function open(bodyMd: string, onMessage: (message: Message) => void) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  const message = { id: 'm1', conversationId: 'c1', streamSeq: 2, authorId: 'u1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1, bodyMd, deleted: false, createdAt: '2026-11-05T02:00:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [] } as Message
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <I18nProvider>
          <MessageRow message={message} currentUserId="u1" names={{}} scrollRoot={null} onVisible={() => undefined} onMessage={onMessage} onNotFound={() => undefined} onManualUnread={() => undefined} compact={false} />
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: /Message actions/ }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
  return screen.getByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement
}

describe('a message edit that meets a newer version', () => {
  it('M63: my edit is kept as written; re-applying it on the newer text carries the reference as the newer token', async () => {
    const ref = (token: string) => `[restricted](penfii:restricted/${token})`
    api.editMessage.mockRejectedValue(new ApiError(409, 'version_conflict', 'conflict', { version: 3, bodyMd: `a\n\nb newer\n\n참고 ${ref(NEW)}` }))
    const onMessage = vi.fn()
    const box = open(`a\n\nb\n\n참고 ${ref(OLD)}`, onMessage)
    const mine = `a mine\n\nb\n\n참고 ${ref(OLD)}`
    fireEvent.change(box, { target: { value: mine } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = await screen.findByText(/What you wrote is still here/)
    expect((screen.getByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement).value).toBe(mine)
    fireEvent.click(within(alert.closest('[role=alert]') as HTMLElement).getByRole('button', { name: 'Re-apply on the latest' }))
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement).value).toBe(`a mine\n\nb newer\n\n참고 ${ref(NEW)}`))
    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ version: 3 }))
  })

  it('M63: dropping my edit for the newer text is asked once more', async () => {
    api.editMessage.mockRejectedValue(new ApiError(409, 'version_conflict', 'conflict', { version: 3, bodyMd: `newer [restricted](penfii:restricted/${NEW}) text` }))
    const box = open(`mine [restricted](penfii:restricted/${OLD}) text`, vi.fn())
    fireEvent.change(box, { target: { value: `mine edited [restricted](penfii:restricted/${OLD}) text` } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const alert = (await screen.findByText(/What you wrote is still here/)).closest('[role=alert]') as HTMLElement
    fireEvent.click(within(alert).getByRole('button', { name: 'Discard my changes…' }))
    expect((screen.getByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement).value).toContain('mine edited')
    fireEvent.click(within(alert).getByRole('button', { name: 'Discard my changes and load the latest' }))
    await waitFor(() => expect((screen.getByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement).value).toBe(`newer [restricted](penfii:restricted/${NEW}) text`))
  })
})
