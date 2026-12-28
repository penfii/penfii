import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { NoticeHost } from '../../design/notices'
import { DESKTOP, setViewport } from '../../test/viewport'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), putReaction: vi.fn(), deleteReaction: vi.fn(), me: vi.fn(), serverInfo: vi.fn() }))
vi.mock('../../api', () => ({ api }))
const clipboard = vi.hoisted(() => ({ writeClipboard: vi.fn() }))
vi.mock('../../ui/clipboard', async (original) => ({ ...(await original<typeof import('../../ui/clipboard')>()), writeClipboard: clipboard.writeClipboard }))

import { MessageRow } from './MessageRow'

function message(patch: Partial<Message> = {}): Message {
  return {
    id: 'm1', conversationId: 'c1', streamSeq: 2, authorId: 'u1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1,
    bodyMd: 'hello', deleted: false, createdAt: '2026-11-05T02:00:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [], ...patch,
  } as Message
}

function mount(patch: Partial<Message> = {}, props: { readOnly?: boolean; tabbable?: boolean; currentUserId?: string; threadHref?: string | null } = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/w/w1/c/c1']}>
        <I18nProvider>
          <NoticeHost />
          <Routes>
            <Route path="/w/:workspaceId/c/:conversationId" element={
          <div className="scroller">
            <MessageRow
              message={message(patch)}
              currentUserId={props.currentUserId ?? 'u1'}
              names={{}}
              scrollRoot={null}
              onVisible={() => undefined}
              onMessage={() => undefined}
              onNotFound={() => undefined}
              onManualUnread={() => undefined}
              threadHref={props.threadHref === undefined ? '/w/w1/c/c1/t/m1' : (props.threadHref ?? undefined)}
              onComment={() => undefined}
              readOnly={props.readOnly}
              tabbable={props.tabbable ?? true}
            />
          </div>
            } />
          </Routes>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  // jsdom has no scrollIntoView; the hover menu asks for it when it opens.
  Element.prototype.scrollIntoView = vi.fn()
  setViewport(DESKTOP)
  localStorage.clear()
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.me.mockResolvedValue({ id: 'u1', displayName: 'Alice', email: 'a@example.test' })
  api.serverInfo.mockResolvedValue({ features: [], limits: {} })
  clipboard.writeClipboard.mockResolvedValue(true)
})
afterEach(cleanup)

const bar = () => screen.getByRole('toolbar', { name: 'Quick message actions' })
const barNames = () => within(bar()).getAllByRole('button').concat(within(bar()).queryAllByRole('link')).map((item) => item.getAttribute('aria-label'))
const menuNames = () => within(screen.getByRole('menu', { name: 'Message actions' })).getAllByRole('menuitem').map((item) => item.textContent?.trim())

describe('the quick action bar of a message (PFI-159)', () => {
  it('holds reaction, thread reply, later and more, in that order, with the reply named by words', () => {
    mount()
    expect(within(bar()).getByRole('button', { name: 'Add reaction' })).toBeTruthy()
    const reply = within(bar()).getByRole('link', { name: 'Reply in thread' })
    expect(reply.textContent).toContain('Reply')
    const order = [...bar().querySelectorAll('[data-bar-item]')].map((item) => item.getAttribute('aria-label'))
    expect(order).toEqual(['Add reaction', 'Reply in thread', 'Save for later', 'Message actions'])
    expect(barNames()).toContain('Message actions')
  })

  it('names the control under the pointer from the bar, not from the control, and hides the name when the pointer leaves or a press opens the menu', () => {
    mount()
    const later = within(bar()).getByRole('button', { name: 'Save for later' })
    expect(bar().querySelector('.bar-tip')).toBeNull()
    fireEvent.pointerOver(later, { pointerType: 'mouse' })
    expect(bar().querySelector('.bar-tip')?.textContent).toBe('Save for later')
    // The name is a child of the bar: it is not text of the 28px control, which would make the control "wider than itself".
    expect(later.querySelector('.bar-tip')).toBeNull()
    fireEvent.pointerLeave(bar())
    expect(bar().querySelector('.bar-tip')).toBeNull()
    const more = within(bar()).getByRole('button', { name: 'Message actions' })
    fireEvent.pointerOver(more, { pointerType: 'mouse' })
    expect(bar().querySelector('.bar-tip[data-end]')?.textContent).toBe('Message actions')
    fireEvent.click(more)
    expect(bar().querySelector('.bar-tip')).toBeNull()
    // A touch has no hover: no name is drawn for it.
    fireEvent.pointerOver(later, { pointerType: 'touch' })
    expect(bar().querySelector('.bar-tip')).toBeNull()
  })

  it('offers no reaction and no reply in a read-only channel, and keeps the reading actions', () => {
    mount({}, { readOnly: true })
    const order = [...bar().querySelectorAll('[data-bar-item]')].map((item) => item.getAttribute('aria-label'))
    expect(order).toEqual(['Save for later', 'Message actions'])
  })

  it('has one tab stop: the first control while the row is the stop, and none when another row is', () => {
    const view = mount()
    const stops = () => [...bar().querySelectorAll<HTMLElement>('[data-bar-item]')].filter((item) => item.tabIndex === 0)
    expect(stops()).toHaveLength(1)
    expect(stops()[0]?.getAttribute('aria-label')).toBe('Add reaction')
    view.unmount()
    mount({}, { tabbable: false })
    expect([...bar().querySelectorAll<HTMLElement>('[data-bar-item]')].every((item) => item.tabIndex === -1)).toBe(true)
  })

  it('moves between the controls with the arrow keys, Home and End', () => {
    mount()
    const items = () => [...bar().querySelectorAll<HTMLElement>('[data-bar-item]')]
    act(() => items()[0]?.focus())
    fireEvent.keyDown(items()[0] as HTMLElement, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(items()[1])
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' })
    expect(document.activeElement).toBe(items()[items().length - 1])
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Home' })
    expect(document.activeElement).toBe(items()[0])
  })

  it('opens the menu in the order of the design, and returns the focus to the more button on Escape', () => {
    mount()
    const more = within(bar()).getByRole('button', { name: 'Message actions' })
    fireEvent.click(more)
    expect(menuNames()).toEqual(['Copy message link', 'Copy text', 'Create work', 'Mark unread from here', 'Reply to this message', 'Edit', 'History', 'Delete'])
    fireEvent.keyDown(screen.getByRole('menu', { name: 'Message actions' }), { key: 'Escape' })
    expect(screen.queryByRole('menu', { name: 'Message actions' })).toBeNull()
    expect(document.activeElement).toBe(more)
  })

  it('hides the Ticket entry when every Project is archived, and shows it otherwise', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Old', archivedAt: '2026-10-01T00:00:00Z' }], channels: [], dms: [] })
    mount()
    await waitFor(() => expect(api.getSpace).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    fireEvent.click(within(bar()).getByRole('button', { name: 'Message actions' }))
    await waitFor(() => expect(menuNames()).not.toContain('Create work'))
  })

  it('shows no edit, history or delete on another person’s message', () => {
    mount({}, { currentUserId: 'u2' })
    fireEvent.click(within(bar()).getByRole('button', { name: 'Message actions' }))
    expect(menuNames()).not.toContain('Edit')
    expect(menuNames()).not.toContain('History')
    expect(menuNames()).not.toContain('Delete')
  })

  it('opens the menu from the keyboard with Shift+F10 on the row', () => {
    const view = mount()
    fireEvent.keyDown(view.container.querySelector('article') as Element, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menu', { name: 'Message actions' })).toBeTruthy()
  })

  it('names the row for assistive technology by its author and time', () => {
    const view = mount()
    expect(view.container.querySelector('article')?.getAttribute('aria-label')).toMatch(/^Alice, /)
  })
})

// UI-3 H-1: by keyboard an item holds the focus and is removed with the menu.
describe('the focus after a menu item chosen by keyboard', () => {
  const choose = (name: string) => {
    fireEvent.click(within(bar()).getByRole('button', { name: 'Message actions' }))
    const item = screen.getByRole('menuitem', { name })
    item.focus()
    fireEvent.click(item, { detail: 0 })
  }

  it('returns to the message actions when the delete question is cancelled', async () => {
    mount()
    choose('Delete')
    fireEvent.click(await screen.findByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(document.activeElement).toBe(within(bar()).getByRole('button', { name: 'Message actions' })))
  })

  it('stays on the message actions after an action that opens nothing to focus', () => {
    mount()
    choose('Copy text')
    expect(document.activeElement).toBe(within(bar()).getByRole('button', { name: 'Message actions' }))
  })
})

describe('copying the link of a message (PFI-158)', () => {
  it('copies the link of the message in this workspace, says so, and puts the focus back on the actions', async () => {
    mount()
    const more = within(bar()).getByRole('button', { name: 'Message actions' })
    fireEvent.click(more)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy message link' }))
    await waitFor(() => expect(clipboard.writeClipboard).toHaveBeenCalledTimes(1))
    const link = String(clipboard.writeClipboard.mock.calls[0]?.[0])
    expect(link).toBe(`${window.location.origin}/w/w1/c/c1?message=m1`)
    expect(await screen.findByText('Message link copied.')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(more))
  })

  it('offers the link in a dialog, selected, when the browser refuses to copy', async () => {
    clipboard.writeClipboard.mockResolvedValue(false)
    mount()
    fireEvent.click(within(bar()).getByRole('button', { name: 'Message actions' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy message link' }))
    const dialog = await screen.findByRole('dialog', { name: 'Message link' })
    const field = within(dialog).getByRole('textbox') as HTMLInputElement
    expect(field.readOnly).toBe(true)
    expect(field.value).toBe(`${window.location.origin}/w/w1/c/c1?message=m1`)
    expect(document.activeElement).toBe(field)
  })
})

describe('the list in two densities (PFI-162)', () => {
  it('shows the time of the newest reply beside the count', () => {
    mount({ replyCount: 3, lastReplyAt: '2026-11-05T05:30:00Z' })
    expect(document.querySelector('.reply-count')?.textContent).toMatch(/^Replies: 3 · /)
    cleanup()
    mount({ replyCount: 3 })
    expect(document.querySelector('.reply-count')?.textContent).toBe('Replies: 3')
  })

  it('draws a row of the compact density with the time in the gutter', () => {
    localStorage.setItem('penfii.chat.density', 'compact')
    const view = mount()
    expect(view.container.querySelector('article')?.getAttribute('data-density')).toBe('compact')
    expect(view.container.querySelector('.gutter-time')).not.toBeNull()
  })

  it('keeps the basic density by default, with the avatar in the gutter', () => {
    const view = mount()
    expect(view.container.querySelector('article')?.getAttribute('data-density')).toBe('basic')
    expect(view.container.querySelector('.gutter-time')).toBeNull()
  })
})

describe('the quick reactions by keyboard', () => {
  it('give the focus back to their button after a pick or Escape, not to the page', () => {
    mount()
    const toggle = within(bar()).getByRole('button', { name: 'Add reaction' })
    const open = () => {
      fireEvent.click(toggle)
      const first = bar().querySelector<HTMLButtonElement>('.reaction-popover button')!
      first.focus()
      return first
    }
    // Enter or Space on a button is a click with no pointer (detail 0).
    fireEvent.click(open(), { detail: 0 })
    expect(bar().querySelector('.reaction-popover')).toBeNull()
    expect(document.activeElement).toBe(toggle)
    fireEvent.keyDown(open(), { key: 'Escape' })
    expect(bar().querySelector('.reaction-popover')).toBeNull()
    expect(document.activeElement).toBe(toggle)
  })
})
