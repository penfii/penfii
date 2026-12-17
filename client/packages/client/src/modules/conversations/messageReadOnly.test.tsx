import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import type { Message } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { DESKTOP, PHONE, setViewport } from '../../test/viewport'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), putReaction: vi.fn(), deleteReaction: vi.fn(), editMessage: vi.fn(), deleteMessage: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { MessageRow } from './MessageRow'

// A read-only channel (its Team is archived): what writes is not offered, what reads stays, and the switch is live (a re-render).
const message = {
  id: 'm1', conversationId: 'c1', streamSeq: 2, authorId: 'u1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 2,
  bodySchemaVersion: 1, bodyMd: 'hello', body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] }, deleted: false,
  createdAt: '2026-11-05T02:00:00Z', editedAt: '2026-11-05T03:00:00Z', replyCount: 0, attachments: [],
  reactions: [{ emoji: '👍', count: 1, userIds: ['u2'] }],
} as unknown as Message

function tree(readOnly: boolean) {
  return (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/w/w1/c/c1']}>
        <I18nProvider>
          <Routes>
            <Route path="/w/:workspaceId/c/:conversationId" element={
              <MessageRow
                message={message}
                currentUserId="u1"
                channelRole="MANAGER"
                names={{}}
                scrollRoot={null}
                onVisible={() => undefined}
                onMessage={() => undefined}
                onNotFound={() => undefined}
                onManualUnread={() => undefined}
                threadHref="/w/w1/c/c1/t/m1"
                onComment={() => undefined}
                readOnly={readOnly}
              />
            } />
          </Routes>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function mount(readOnly: boolean) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(tree(readOnly))
}

const sheetOf = (view: ReturnType<typeof mount>) => {
  fireEvent.pointerDown(view.container.querySelector('article') as Element, { pointerType: 'touch', clientX: 4, clientY: 4 })
  act(() => { vi.advanceTimersByTime(600) })
  return screen.getByRole('dialog', { name: 'Message actions' })
}
const names = (menu: HTMLElement) => within(menu).queryAllByRole('menuitem').map((item) => item.textContent?.trim())

beforeEach(() => {
  vi.useFakeTimers()
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('a message in a read-only channel, on a phone', () => {
  beforeEach(() => setViewport(PHONE))

  it('offers no reaction: not in the sheet, and the reactions already there cannot be toggled', () => {
    const writable = mount(false)
    expect(sheetOf(writable).querySelectorAll('.reaction-bar button').length).toBeGreaterThan(0)
    cleanup()
    const view = mount(true)
    expect(sheetOf(view).querySelectorAll('.reaction-bar button')).toHaveLength(0)
    expect((view.container.querySelector('.reaction-pills button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('offers no reply or comment on a message', () => {
    expect(names(sheetOf(mount(false)))).toContain('Reply')
    cleanup()
    expect(names(sheetOf(mount(true)))).not.toContain('Reply')
  })

  it('offers no edit and no delete, and keeps what reads: the link, copy, save for later, mark unread, history', () => {
    const writable = names(sheetOf(mount(false)))
    expect(writable).toEqual(expect.arrayContaining(['Edit', 'Delete']))
    cleanup()
    const readOnly = names(sheetOf(mount(true)))
    expect(readOnly).not.toContain('Edit')
    expect(readOnly).not.toContain('Delete')
    expect(readOnly).toEqual(expect.arrayContaining(['Copy message link', 'Copy text', 'Save for later', 'Mark unread from here', 'History']))
  })

  it('switches live: the open message loses its write actions when the channel turns read-only, and gets them back', () => {
    const view = mount(false)
    expect(view.container.querySelector('.reaction-pills button:disabled')).toBeNull()
    view.rerender(tree(true))
    expect((view.container.querySelector('.reaction-pills button') as HTMLButtonElement).disabled).toBe(true)
    view.rerender(tree(false))
    expect((view.container.querySelector('.reaction-pills button') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('a message in a read-only channel, on a desktop', () => {
  beforeEach(() => setViewport(DESKTOP))

  it('shows no reaction bar and no write item in the More menu', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const view = mount(true)
    expect(view.container.querySelectorAll('.hover-actions .reaction-bar')).toHaveLength(0)
    fireEvent.click(view.container.querySelector('.more-toggle') as Element)
    const menu = screen.getByRole('menu', { name: 'Message actions' })
    expect(names(menu)).not.toContain('Edit')
    expect(names(menu)).not.toContain('Delete')
    expect(names(menu)).not.toContain('Reply')
    expect(names(menu)).toContain('Copy text')
  })
})

describe('an edit that is open when the channel turns read-only', () => {
  beforeEach(() => setViewport(DESKTOP))

  it('is refused with the reason in words, and keeps the text', async () => {
    vi.useRealTimers()
    Element.prototype.scrollIntoView = vi.fn()
    api.editMessage.mockRejectedValue(new ApiError(409, 'channel_read_only', 'the Team is archived, so its channels are read-only'))
    const view = mount(false)
    fireEvent.click(view.container.querySelector('.more-toggle') as Element)
    fireEvent.click(within(screen.getByRole('menu', { name: 'Message actions' })).getByRole('menuitem', { name: 'Edit' }))
    const box = await screen.findByRole('textbox')
    fireEvent.change(box, { target: { value: 'my longer edit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const note = await screen.findByText(/became read-only because its Team was archived/)
    expect(note.textContent).not.toMatch(/channels are read-only/)
    expect(api.editMessage).toHaveBeenCalledTimes(1)
    expect((screen.getByRole('textbox') as HTMLElement).textContent + ((screen.getByRole('textbox') as HTMLInputElement).value ?? '')).toContain('my longer edit')
  })

  it('loses the refusal when the channel is writable again, keeps the text, and leaves other errors alone', async () => {
    vi.useRealTimers()
    Element.prototype.scrollIntoView = vi.fn()
    api.editMessage.mockRejectedValue(new ApiError(409, 'channel_read_only', 'the Team is archived, so its channels are read-only'))
    const view = mount(false)
    fireEvent.click(view.container.querySelector('.more-toggle') as Element)
    fireEvent.click(within(screen.getByRole('menu', { name: 'Message actions' })).getByRole('menuitem', { name: 'Edit' }))
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'my longer edit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText(/became read-only because its Team was archived/)
    view.rerender(tree(true))
    expect(screen.queryByText(/became read-only because its Team was archived/)).not.toBeNull()
    view.rerender(tree(false))
    expect(screen.queryByText(/became read-only because its Team was archived/)).toBeNull()
    expect((screen.getByRole('textbox') as HTMLElement).textContent + ((screen.getByRole('textbox') as HTMLInputElement).value ?? '')).toContain('my longer edit')
    // another failure is not cleared by a channel that was never read-only for the message's view
    api.editMessage.mockRejectedValue(new ApiError(500, 'internal', 'boom'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByRole('alert')
    view.rerender(tree(true))
    view.rerender(tree(false))
    expect(screen.queryByRole('alert')).not.toBeNull()
  })
})