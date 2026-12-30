import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { DESKTOP, PHONE, setViewport } from '../../test/viewport'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), putReaction: vi.fn(), deleteReaction: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { MessageRow } from './MessageRow'

const message = {
  id: 'm1', conversationId: 'c1', streamSeq: 2, authorId: 'u1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1,
  bodySchemaVersion: 1, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }] }, deleted: false,
  createdAt: '2026-11-05T02:00:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [],
} as unknown as Message

const onManualUnread = vi.fn()
function Where() {
  return <output data-testid="where">{useLocation().search}</output>
}
function row(patch: Partial<Message> = {}) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/w/w1/c/c1']}>
        <I18nProvider>
          <Where />
          <Routes>
            <Route path="/w/:workspaceId/c/:conversationId" element={
              <MessageRow message={{ ...message, ...patch }} currentUserId="u1" names={{}} scrollRoot={null} onVisible={() => undefined} onMessage={() => undefined} onNotFound={() => undefined} onManualUnread={onManualUnread} />
            } />
          </Routes>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const hold = (target: Element, type: string) => {
  fireEvent.pointerDown(target, { pointerType: type, clientX: 4, clientY: 4 })
  act(() => { vi.advanceTimersByTime(600) })
}

beforeEach(() => {
  vi.useFakeTimers()
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  onManualUnread.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('a message on a phone', () => {
  beforeEach(() => setViewport(PHONE))

  it('opens its actions in a sheet after a touch is held, with the reactions and the menu', () => {
    const view = row()
    hold(view.container.querySelector('article') as Element, 'touch')
    const sheet = screen.getByRole('dialog', { name: 'Message actions' })
    expect(within(sheet).getAllByRole('menuitem').length).toBeGreaterThan(3)
    expect(within(sheet).getByRole('menuitem', { name: 'Copy text' })).toBeTruthy()
    expect(within(sheet).getByRole('menuitem', { name: 'Edit' })).toBeTruthy()
    expect(sheet.querySelectorAll('.reaction-bar button').length).toBeGreaterThan(0)
  })

  it('does nothing for a held mouse button', () => {
    const view = row()
    hold(view.container.querySelector('article') as Element, 'mouse')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('runs the chosen action and closes the sheet', () => {
    const view = row()
    hold(view.container.querySelector('article') as Element, 'touch')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Mark unread from here' }))
    expect(onManualUnread).toHaveBeenCalledWith(2)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // UI-3 H-2: the sheet gave the focus back to the message's button after the edit box had taken it, so no keyboard.
  it('puts the focus into the edit box when Edit is chosen', () => {
    const view = row({ bodyMd: 'hello' })
    const actions = view.container.querySelector('.message-more') as HTMLElement
    actions.focus()
    fireEvent.click(actions)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    act(() => { vi.advanceTimersByTime(100) })
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
  })

  it('moves to the Ticket form first and closes the sheet after: a sheet that closes first has its Back undo the move (S2)', async () => {
    const view = row()
    hold(view.container.querySelector('article') as Element, 'touch')
    // The form is prepared with real asynchronous work (a module load): real timers from here.
    vi.useRealTimers()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Create work' }))
    // While it is prepared the sheet is open and the address has not moved.
    expect(screen.queryByRole('dialog')).not.toBeNull()
    expect(screen.getByTestId('where').textContent).toBe('')
    await waitFor(() => expect(screen.getByTestId('where').textContent).toContain('panel=ticket-new'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('offers no way to its actions while the message is being edited, so it cannot be deleted under the box (PFI-299)', () => {
    const view = row({ bodyMd: 'hello' })
    const article = view.container.querySelector('article') as Element
    hold(article, 'touch')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(screen.queryByRole('button', { name: 'Message actions' })).toBeNull()
    hold(article, 'touch')
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(screen.getByRole('button', { name: 'Message actions' })).toBeTruthy()
  })

  it('has a visible actions button, because there is no hover: it opens the same sheet', () => {
    const view = row()
    fireEvent.click(view.container.querySelector('.message-more') as Element)
    expect(screen.getByRole('dialog').classList.contains('m-sheet')).toBe(true)
  })

  it('sends a chosen reaction and closes the sheet', () => {
    api.putReaction.mockResolvedValue({})
    const view = row()
    hold(view.container.querySelector('article') as Element, 'touch')
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getAllByRole('button').find((button) => button.getAttribute('aria-label')?.startsWith('React')) as Element)
    expect(api.putReaction).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes on Escape and on the backdrop', () => {
    const view = row()
    hold(view.container.querySelector('article') as Element, 'touch')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    hold(view.container.querySelector('article') as Element, 'touch')
    fireEvent.click(screen.getByText('Close', { selector: '.m-sheet-close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('a message on a desktop-sized window', () => {
  beforeEach(() => {
    setViewport(DESKTOP)
    // jsdom has no scrollIntoView; the hover menu asks for it when it opens.
    Element.prototype.scrollIntoView = vi.fn()
  })

  it('does not react to a long press and keeps the hover menu', () => {
    const view = row()
    hold(view.container.querySelector('article') as Element, 'touch')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(view.container.querySelector('.message-more')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Message actions' }))
    expect(screen.getByRole('menu', { name: 'Message actions' })).toBeTruthy()
  })
})
