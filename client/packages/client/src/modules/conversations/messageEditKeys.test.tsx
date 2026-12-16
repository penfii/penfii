import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ editMessage: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { MessageRow } from './MessageRow'
import { editLastMessage } from './editLast'

Element.prototype.scrollIntoView = () => undefined

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

const base = { conversationId: 'c1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1, deleted: false, createdAt: '2026-11-05T02:00:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [] }

function list(messages: Array<Partial<Message> & { id: string }>, onMessage = vi.fn()) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <I18nProvider>
          <div>
            {messages.map((patch, index) => (
              <MessageRow key={patch.id} message={{ ...base, streamSeq: index + 1, authorId: 'u1', bodyMd: 'hello', ...patch } as Message} currentUserId="u1" names={{}} scrollRoot={null} onVisible={() => undefined} onMessage={onMessage} onNotFound={() => undefined} onManualUnread={() => undefined} compact={false} />
            ))}
            <textarea aria-label="Composer" />
          </div>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return onMessage
}
const editBox = () => screen.queryByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement | null
function openFromMenu() {
  fireEvent.click(screen.getAllByRole('button', { name: /Message actions/ })[0]!)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
}

describe('editing a message (CA-10)', () => {
  it('Enter breaks the line and Ctrl+Enter saves, as every other edit does (PFI-102); the action bar does not cover the box', async () => {
    api.editMessage.mockResolvedValue({ ...base, id: 'm1', streamSeq: 1, authorId: 'u1', bodyMd: 'hello again', version: 2 })
    const onMessage = list([{ id: 'm1' }])
    openFromMenu()
    expect(document.querySelector('.hover-actions')).toBeNull()
    const box = editBox()!
    fireEvent.change(box, { target: { value: 'hello again' } })
    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(true)
    expect(api.editMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.editMessage).toHaveBeenCalledWith('m1', { expectedVersion: 1, bodyMd: 'hello again' }, expect.any(String)))
    await waitFor(() => expect(onMessage).toHaveBeenCalled())
    expect(editBox()).toBeNull()
  })

  it('a file pasted into an edit says that an edit takes no files, and starts no upload (C-2)', async () => {
    list([{ id: 'm1' }])
    openFromMenu()
    fireEvent.paste(editBox()!, { clipboardData: { files: [new File(['x'], 'pic.png', { type: 'image/png' })], getData: () => '' } })
    expect(await screen.findByText('Files cannot be added in an edit. Send them in a new message.')).toBeTruthy()
  })

  it('an edit saved offline says so in an alert beside the box and keeps the text (C-5b)', async () => {
    api.editMessage.mockRejectedValue(new ApiError(0, 'offline', 'You are offline'))
    list([{ id: 'm1' }])
    openFromMenu()
    fireEvent.change(editBox()!, { target: { value: 'changed offline' } })
    fireEvent.keyDown(editBox()!, { key: 'Enter', ctrlKey: true })
    expect((await screen.findByRole('alert')).textContent).toBe('You are offline, so this change was not made. Try again once you are connected.')
    expect(editBox()!.value).toBe('changed offline')
  })

  it('an unsaved edit outlives a reload: it is offered, continued with its text and saved against the version it started from (C-5)', async () => {
    list([{ id: 'm1' }])
    openFromMenu()
    fireEvent.change(editBox()!, { target: { value: 'half done' } })
    cleanup() // a reload: the tab and its storage stay, the page is gone
    api.editMessage.mockResolvedValue({ ...base, id: 'm1', streamSeq: 1, authorId: 'u1', bodyMd: 'half done', version: 3 })
    list([{ id: 'm1', version: 2, bodyMd: 'hello, changed meanwhile' }])
    expect(editBox()).toBeNull()
    expect(screen.getByText('You have an edit that was not saved')).toBeTruthy()
    // The Edit action goes to the offer; it does not open a second, empty edit over the kept text.
    fireEvent.click(screen.getAllByRole('button', { name: /Message actions/ })[0]!)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(editBox()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }))
    expect(editBox()!.value).toBe('half done')
    fireEvent.keyDown(editBox()!, { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(api.editMessage).toHaveBeenCalledWith('m1', { expectedVersion: 1, bodyMd: 'half done' }, expect.any(String)))
  })

  it('discarding the kept edit, or cancelling the edit, leaves nothing to offer (C-5)', () => {
    list([{ id: 'm1' }])
    openFromMenu()
    fireEvent.change(editBox()!, { target: { value: 'half done' } })
    cleanup()
    list([{ id: 'm1' }])
    fireEvent.click(screen.getByRole('button', { name: 'Discard the unsaved edit' }))
    expect(screen.queryByText('You have an edit that was not saved')).toBeNull()
    cleanup()
    list([{ id: 'm1' }])
    expect(screen.queryByText('You have an edit that was not saved')).toBeNull()
    openFromMenu()
    fireEvent.change(editBox()!, { target: { value: 'again' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    cleanup()
    list([{ id: 'm1' }])
    expect(screen.queryByText('You have an edit that was not saved')).toBeNull()
  })

  it('Escape leaves an unchanged edit at once and gives the focus back to where it started', async () => {
    list([{ id: 'm1' }])
    openFromMenu()
    fireEvent.keyDown(editBox()!, { key: 'Escape' })
    expect(editBox()).toBeNull()
    // The actions button is drawn again once the edit closes (it would cover the box meanwhile).
    await waitFor(() => expect(document.activeElement).toBe(screen.getAllByRole('button', { name: /Message actions/ })[0]))
  })

  it('opens without the stored text\'s last line break, so one line is one line; Escape then leaves it at once', async () => {
    list([{ id: 'm1', bodyMd: 'one line\n' }])
    openFromMenu()
    expect(editBox()!.value).toBe('one line')
    fireEvent.keyDown(editBox()!, { key: 'Escape' })
    await waitFor(() => expect(editBox()).toBeNull())
  })

  it('Escape with a changed text asks, and keeps the text when the person goes on editing', async () => {
    list([{ id: 'm1' }])
    openFromMenu()
    fireEvent.change(editBox()!, { target: { value: 'changed' } })
    fireEvent.keyDown(editBox()!, { key: 'Escape' })
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull())
    expect(editBox()!.value).toBe('changed')
    fireEvent.keyDown(editBox()!, { key: 'Escape' })
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(editBox()).toBeNull())
  })
})

describe('ArrowUp in an empty composer (CC-27)', () => {
  it('edits my last message in the list, and the focus comes back to the composer', async () => {
    list([{ id: 'm1', bodyMd: 'first' }, { id: 'm2', bodyMd: 'second' }, { id: 'm3', authorId: 'u2', bodyMd: 'theirs' }])
    const composer = screen.getByRole('textbox', { name: 'Composer' })
    composer.focus()
    expect(editLastMessage(composer)).toBe(true)
    await waitFor(() => expect(editBox()?.value).toBe('second'))
    fireEvent.keyDown(editBox()!, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(composer))
  })

  it('does nothing when my last message cannot be edited (deleted)', () => {
    list([{ id: 'm1', bodyMd: 'first' }, { id: 'm2', bodyMd: null, deleted: true }])
    expect(editLastMessage(screen.getByRole('textbox', { name: 'Composer' }))).toBe(false)
    expect(editBox()).toBeNull()
  })
})
