import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'

const api = vi.hoisted(() => ({ me: vi.fn(), serverInfo: vi.fn() }))
vi.mock('../../api', () => ({ api }))
// A row draws its body once per render, so this counts the rows that were drawn again.
const drawn = vi.hoisted(() => [] as string[])
vi.mock('./MessageBody', () => ({ MessageBody: ({ message }: { message: { id: string } }) => { drawn.push(message.id); return null } }))

import { MessageRow } from './MessageRow'

beforeEach(() => {
  drawn.length = 0
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  api.me.mockResolvedValue({ id: 'u0', displayName: 'Me', email: 'me@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
})

const message = (id: string, streamSeq: number) =>
  ({ id, conversationId: 'c1', streamSeq, authorId: 'u1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1, bodyMd: id, deleted: false, createdAt: '2026-11-05T02:00:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [] }) as unknown as Message

const names = {}
const client = new QueryClient()

/** The way the lists draw their rows: every callback is a new function on every render. */
function List({ messages, called }: { messages: Message[]; called: (text: string) => void }) {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <I18nProvider>
          {messages.map((item) => (
            <MessageRow key={item.id} message={item} currentUserId="u1" names={names} scrollRoot={null} onVisible={() => undefined} onMessage={() => undefined} onNotFound={() => undefined} onManualUnread={() => undefined} onFocusRow={() => called(`${item.id} of ${messages.length}`)} />
          ))}
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

describe('the rows of a long list', () => {
  it('are not drawn again when only the list was, and a new one draws only itself', () => {
    const called = vi.fn()
    const two = [message('m1', 1), message('m2', 2)]
    const view = render(<List messages={two} called={called} />)
    expect(drawn).toEqual(['m1', 'm2'])
    drawn.length = 0
    view.rerender(<List messages={two} called={called} />)
    expect(drawn).toEqual([])
    view.rerender(<List messages={[...two, message('m3', 3)]} called={called} />)
    expect(drawn).toEqual(['m3'])
    // A row that was not drawn again still calls what the list gave it last.
    fireEvent.focus(screen.getAllByRole('article')[0]!)
    expect(called).toHaveBeenCalledWith('m1 of 3')
  })
})
