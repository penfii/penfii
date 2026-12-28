import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@penfii/contracts'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ editMessage: vi.fn(), deleteMessage: vi.fn(), putReaction: vi.fn(), deleteReaction: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { MessageRow } from './MessageRow'
import { editLastMessage } from './editLast'

// What happens to a row when something else happens to its message while the person is at work on it.

Element.prototype.scrollIntoView = () => undefined

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

const stored = { id: 'm1', conversationId: 'c1', streamSeq: 1, authorId: 'u1', authorDisplayName: 'Alice', authorKind: 'HUMAN', threadRootId: null, replyToId: null, version: 1, bodyMd: 'hello', deleted: false, createdAt: '2026-11-05T02:00:00Z', editedAt: null, replyCount: 0, reactions: [], attachments: [] } as unknown as Message

/** A list of one row that holds its message as the Timeline does; `arrive` is a change coming from elsewhere. */
function mount() {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  let now = stored
  let set: (message: Message) => void = () => undefined
  function List() {
    const [message, setMessage] = useState(stored)
    set = setMessage
    now = message
    return (
      <div>
        <MessageRow message={message} currentUserId="u1" names={{}} scrollRoot={null} onVisible={() => undefined} onMessage={setMessage} onNotFound={() => undefined} onManualUnread={() => undefined} />
        <textarea aria-label="Composer" />
      </div>
    )
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <I18nProvider>
          <List />
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { message: () => now, arrive: (patch: Partial<Message>) => act(() => set({ ...now, ...patch })) }
}

const editBox = () => screen.queryByRole('textbox', { name: 'Your edit' }) as HTMLTextAreaElement | null
function menu(item: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Message actions' }))
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}
function react() {
  fireEvent.click(screen.getByRole('button', { name: 'Add reaction' }))
  fireEvent.click(screen.getByRole('button', { name: /👍/ }))
}
/** A request the test answers when it chooses. */
function held(mock: typeof api.putReaction) {
  let fail: (error: unknown) => void = () => undefined
  mock.mockReturnValue(new Promise((_resolve, reject) => { fail = reject }))
  return (error: unknown) => act(async () => { fail(error) })
}

describe('a change that arrives while the message is being edited', () => {
  it('leaves the typed text, and the save goes against the version the edit started from', async () => {
    api.editMessage.mockReturnValue(new Promise(() => undefined))
    const list = mount()
    menu('Edit')
    fireEvent.change(editBox()!, { target: { value: 'mine' } })
    list.arrive({ bodyMd: 'theirs', version: 2 })
    expect(editBox()!.value).toBe('mine')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.editMessage).toHaveBeenCalledWith('m1', { expectedVersion: 1, bodyMd: 'mine' }, expect.any(String)))
  })

  it('that deletes it leaves the typed text, and the refused save is said', async () => {
    api.editMessage.mockRejectedValue(new ApiError(409, 'message_deleted', 'deleted message cannot be edited'))
    const list = mount()
    menu('Edit')
    fireEvent.change(editBox()!, { target: { value: 'mine' } })
    list.arrive({ bodyMd: null, deleted: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(editBox()!.value).toBe('mine')
  })
})

describe('asking to edit a message that is being edited', () => {
  it('by ArrowUp in the composer keeps what was typed and goes back into the box', async () => {
    mount()
    menu('Edit')
    fireEvent.change(editBox()!, { target: { value: 'mine' } })
    const composer = screen.getByRole('textbox', { name: 'Composer' })
    composer.focus()
    await act(async () => { editLastMessage(composer) })
    expect(editBox()!.value).toBe('mine')
    expect(document.activeElement).toBe(editBox())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(document.activeElement).toBe(composer))
  })
})

describe('the end of an edit', () => {
  it('by Cancel gives the focus back to the actions button', async () => {
    mount()
    menu('Edit')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Message actions' })))
  })
})

describe('a reaction', () => {
  it('shows at once, and is taken back with the reason when it is refused', async () => {
    const answer = held(api.putReaction)
    const list = mount()
    react()
    expect(list.message().reactions[0]?.userIds).toEqual(['u1'])
    await answer(new Error('no'))
    expect(list.message().reactions).toEqual([])
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('that is refused takes back only itself: a change that arrived meanwhile stays', async () => {
    const answer = held(api.putReaction)
    const list = mount()
    react()
    list.arrive({ bodyMd: 'edited meanwhile', version: 2, reactions: [{ emoji: '🎉', count: 1, reactedByMe: false, userIds: ['u2'] }, ...list.message().reactions] })
    await answer(new Error('no'))
    expect(list.message()).toMatchObject({ bodyMd: 'edited meanwhile', version: 2 })
    expect(list.message().reactions.map((reaction) => reaction.emoji)).toEqual(['🎉'])
  })

  it('sends nothing while one is on its way', () => {
    held(api.putReaction)
    mount()
    react()
    fireEvent.click(screen.getByRole('button', { name: '👍 1' }))
    expect(api.putReaction).toHaveBeenCalledTimes(1)
    expect(api.deleteReaction).not.toHaveBeenCalled()
  })
})

describe('the menu and the picker of a row', () => {
  it('are closed when the pointer leaves the row', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Message actions' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add reaction' }))
    fireEvent.mouseLeave(screen.getByRole('article'))
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.querySelector('.reaction-popover')).toBeNull()
  })

  it('go with a message that is deleted while they are open', () => {
    const list = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Message actions' }))
    list.arrive({ bodyMd: null, deleted: true })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(screen.queryByRole('toolbar')).toBeNull()
  })
})
