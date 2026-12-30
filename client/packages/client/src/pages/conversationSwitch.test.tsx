import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement, useEffect, useState, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Space } from '@penfii/contracts'
import { renderHook } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { useFileUploads } from '../modules/files/useFileUploads'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), serverInfo: vi.fn(), getDraft: vi.fn(), saveDraft: vi.fn(), deleteDraft: vi.fn(), closeDraft: vi.fn(), sendMessage: vi.fn(), listMessages: vi.fn(), listThread: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn(), getConversationCounts: vi.fn() }))
vi.mock('../modules/files/upload', () => ({ putFile: () => ({ done: Promise.resolve({ state: 'AVAILABLE', mime: 'text/plain' }), abort: () => undefined }), UploadHttpError: class extends Error {} }))
vi.mock('../api', () => ({ api }))
// What the conversation's list shows, put there by hand: the live event of a message.
const onScreen = vi.hoisted(() => ({ show: (_messages: unknown[]) => undefined as unknown }))
type Attempt = { text: string } | null
// Stand-ins that keep what the real parts keep of their own: the composer its attached files, the lists the failed send.
vi.mock('../modules/conversations', async () => {
  const { useOutboundMessage } = await import('../modules/conversations/useOutboundMessage')
  const Composer = ({ value, onChange, onSend, label, busy }: { value: string; onChange: (v: string) => void; onSend: (ids: string[]) => void; label: string; busy: boolean }) => {
    const [files, setFiles] = useState(0)
    return createElement('div', null,
      createElement('textarea', { 'aria-label': label, value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) }),
      createElement('button', { onClick: () => setFiles(files + 1) }, `attach ${label} ${String(files)}`),
      createElement('button', { disabled: busy, onClick: () => onSend(Array.from({ length: files }, (_, i) => `file${String(i)}`)) }, `send ${label}`))
  }
  const list = (where: string) => ({ attempt, onRetry }: { attempt: Attempt; onRetry: () => void }) =>
    attempt ? createElement('button', { onClick: onRetry }, `failed in ${where}: ${attempt.text}`) : null
  return {
    Composer,
    ConversationLiveProvider: ({ children }: { children: ReactNode }) => createElement('div', null, children),
    ThreadPanel: (props: { attempt: Attempt; onRetry: () => void; onComment: (id: string) => void }) => createElement('div', null,
      createElement('button', { onClick: () => props.onComment('m1') }, 'comment on m1'),
      createElement(list('thread'), props)),
    Timeline: (props: { attempt: Attempt; onRetry: () => void; onMessages?: (messages: unknown[]) => void }) => {
      const [messages, setMessages] = useState<unknown[]>([])
      onScreen.show = setMessages
      const { onMessages } = props
      useEffect(() => { onMessages?.(messages) }, [messages, onMessages])
      return createElement(list('channel'), props)
    },
    useOutboundMessage,
  }
})

import { ConversationPane } from './ConversationPane'
import { clearSessionMemory } from '../app/sessionMemory'
import { forgetUnsent, noteUnsent, unsentTexts } from '../app/unsent'
import { adoptUser, endUserSession } from '../app/userBoundary'
import { handOver, outboundTarget } from '../modules/conversations/useOutboundMessage'
import { I18nProvider } from '../i18n/I18nProvider'

const space: Space = {
  teams: [], projects: [], dms: [],
  channels: ['a', 'b'].map((id) => ({
    id, conversationId: id, workspaceId: 'w', name: id, description: null, topic: null, visibility: 'PUBLIC',
    teamId: null, projectId: null, allowMemberInvites: false, archivedAt: null, role: 'MEMBER', joined: true, unreadCount: 0,
  })) as Space['channels'],
}
const pane = (conversationId: string, threadRootId: string | null = null, currentUserId = 'u', workspaceId = 'w') =>
  <ConversationPane workspaceId={workspaceId} conversationId={conversationId} threadRootId={threadRootId} currentUserId={currentUserId} names={{}} showDmWarning={false} heading="# x" threadBase={`/w/w/c/${conversationId}`} />

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue(space)
  api.serverInfo.mockResolvedValue({ limits: { messageBodyMaxBytes: 65536 } })
  api.getDraft.mockResolvedValue(null)
  api.saveDraft.mockResolvedValue({ generation: 'g' })
  api.closeDraft.mockResolvedValue(undefined)
  api.sendMessage.mockRejectedValue(new Error('down'))
  api.getConversationCounts.mockImplementation((_workspaceId: string, ids: string[]) => Promise.resolve({ items: ids.map((conversationId) => ({ conversationId, unreadCount: 0, lastMessageAt: null, lastMessagePreview: null })) }))
})
afterEach(() => {
  cleanup()
  clearSessionMemory()
  vi.clearAllMocks()
})

async function failToSend(label: RegExp, text: string) {
  fireEvent.change(await screen.findByRole('textbox', { name: label }), { target: { value: text } })
  await waitFor(() => expect(api.serverInfo).toHaveBeenCalled())
  await act(async () => { await Promise.resolve() })
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^send ${label.source}`, 'i') }))
}

const keys = () => api.sendMessage.mock.calls.map((call) => call[2] as string)
const box = (label: RegExp) => screen.getByRole('textbox', { name: label }) as HTMLTextAreaElement
const failed = (where: string, text: string) => screen.queryByRole('button', { name: `failed in ${where}: ${text}` })

async function start(conversationId: string, threadRootId: string | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}><I18nProvider><MemoryRouter>{children}</MemoryRouter></I18nProvider></QueryClientProvider>
  )
  const view = render(pane(conversationId, threadRootId), { wrapper })
  await waitFor(() => expect(api.getDraft).toHaveBeenCalled())
  return view
}

describe('A message that was sent', () => {
  it('has its conversation counted, and the Space is not read again', async () => {
    await start('a')
    await waitFor(() => expect(api.getSpace).toHaveBeenCalledTimes(1))
    for (const text of ['one', 'two']) {
      api.sendMessage.mockResolvedValueOnce({ id: text, streamSeq: 9 })
      await failToSend(/write a message/i, text)
      await waitFor(() => expect(box(/write a message/i).value).toBe(''))
    }
    expect(api.sendMessage).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(api.getConversationCounts.mock.calls).toEqual([['w', ['a']], ['w', ['a']]]))
    expect(api.getSpace).toHaveBeenCalledTimes(1)
  })
})

describe('Going to another conversation or thread', () => {
  it('keeps a failed send, its files and its key where it was written, and sends it again there', async () => {
    const view = await start('a')
    fireEvent.click(await screen.findByRole('button', { name: /^attach write a message 0/i }))
    await failToSend(/write a message/i, 'only for a')
    await screen.findByRole('button', { name: 'failed in channel: only for a' })
    view.rerender(pane('b'))
    expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
    expect(screen.getByRole('button', { name: /^attach write a message 0/i })).toBeTruthy()
    view.rerender(pane('a'))
    fireEvent.click(failed('channel', 'only for a')!)
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    const [first, again] = api.sendMessage.mock.calls
    expect(again[0]).toBe('a')
    expect(again[1]).toMatchObject({ bodyMd: 'only for a', threadRootId: null, fileIds: ['file0'] })
    expect(again[2]).toBe(first[2])
  })

  it('lets the next place send while the first is still sending, each with its own key, and lands the answer in its own', async () => {
    let answer: (message: unknown) => void = () => undefined
    api.sendMessage.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const view = await start('a')
    await failToSend(/write a message/i, 'same words')
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1))
    view.rerender(pane('b'))
    fireEvent.change(box(/write a message/i), { target: { value: 'same words' } })
    fireEvent.click(screen.getByRole('button', { name: /^send write a message/i }))
    await screen.findByRole('button', { name: 'failed in channel: same words' })
    expect(new Set(keys()).size).toBe(2)
    expect(api.sendMessage.mock.calls[1][0]).toBe('b')
    fireEvent.change(box(/write a message/i), { target: { value: 'same words' } })
    await act(async () => { answer({ id: 'm', streamSeq: 1 }) })
    // The answer for a touches neither b's box nor b's failed send.
    expect(box(/write a message/i).value).toBe('same words')
    expect(failed('channel', 'same words')).toBeTruthy()
    view.rerender(pane('a'))
    expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
  })

  it('keeps each thread and the channel apart', async () => {
    const view = await start('a', 'r1')
    await failToSend(/write a reply/i, 'for thread one')
    await screen.findByRole('button', { name: 'failed in thread: for thread one' })
    expect(screen.queryByRole('button', { name: /failed in channel/ })).toBeNull()
    view.rerender(pane('a', 'r2'))
    expect(screen.queryByRole('button', { name: /failed in thread/ })).toBeNull()
    await failToSend(/write a reply/i, 'for thread two')
    await screen.findByRole('button', { name: 'failed in thread: for thread two' })
    view.rerender(pane('a', 'r1'))
    fireEvent.click(failed('thread', 'for thread one')!)
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(3))
    expect(api.sendMessage.mock.calls[2][1]).toMatchObject({ threadRootId: 'r1' })
    expect(keys()[2]).toBe(keys()[0])
    expect(keys()[1]).not.toBe(keys()[0])
  })

  it('shows nothing to another account or Workspace, and nothing after the session ends', async () => {
    adoptUser('u')
    const view = await start('a')
    await failToSend(/write a message/i, 'mine')
    await screen.findByRole('button', { name: 'failed in channel: mine' })
    view.rerender(pane('a', null, 'someone-else'))
    expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
    view.rerender(pane('a', null, 'u', 'other-workspace'))
    expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
    view.rerender(pane('a'))
    expect(failed('channel', 'mine')).toBeTruthy()
    act(() => endUserSession(new QueryClient(), { forget: false }))
    view.rerender(pane('a'))
    expect(failed('channel', 'mine')).toBeNull()
    // The same person again: the session ended by itself, what they typed is still theirs.
    act(() => { adoptUser('u') })
    view.rerender(pane('a', null, 'u'))
    await waitFor(() => expect(failed('channel', 'mine')).toBeTruthy())
  })

  it('keeps a failed "comment on" reply replying to the same message when the thread is come back to', async () => {
    const view = await start('a', 'r1')
    fireEvent.click(await screen.findByRole('button', { name: 'comment on m1' }))
    await failToSend(/write a reply/i, 'on that one')
    await screen.findByRole('button', { name: 'failed in thread: on that one' })
    view.rerender(pane('b'))
    view.rerender(pane('a', 'r1'))
    fireEvent.change(box(/write a reply/i), { target: { value: 'on that one' } })
    fireEvent.click(screen.getByRole('button', { name: /^send write a reply/i }))
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    expect(api.sendMessage.mock.calls[1][1]).toMatchObject({ replyToId: 'm1' })
    expect(keys()[1]).toBe(keys()[0])
  })
})

/** The answer of a send is lost: its own message, when it is on screen, says that it arrived. */
describe('a send whose message is on screen', () => {
  const arrived = { authorId: 'u', bodyMd: 'it got there', replyToId: null, attachments: [{ fileId: 'file0' }] }
  async function sendingWithAFile() {
    let giveUp: (cause: Error) => void = () => undefined
    api.sendMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => { giveUp = reject }))
    await start('a')
    fireEvent.click(await screen.findByRole('button', { name: /^attach write a message 0/i }))
    await failToSend(/write a message/i, 'it got there')
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1))
    return () => act(async () => { giveUp(new Error('no answer')) })
  }
  const nothingLeft = () => {
    expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
    expect(box(/write a message/i).value).toBe('')
  }

  it('leaves nothing when the message came first and the send is given up on after', async () => {
    const giveUp = await sendingWithAFile()
    act(() => { onScreen.show([arrived]) })
    await giveUp()
    nothingLeft()
  })

  it('leaves nothing when the send failed first and the message comes after', async () => {
    const giveUp = await sendingWithAFile()
    await giveUp()
    expect(failed('channel', 'it got there')).toBeTruthy()
    act(() => { onScreen.show([arrived]) })
    nothingLeft()
  })

  it('keeps the failed row when the message is another person\'s', async () => {
    const giveUp = await sendingWithAFile()
    act(() => { onScreen.show([{ ...arrived, authorId: 'other' }]) })
    await giveUp()
    expect(failed('channel', 'it got there')).toBeTruthy()
    expect(box(/write a message/i).value).toBe('it got there')
  })
})

/** UI-2-S-1: the row's button sends what the row shows, and nothing else. */
describe('Send again on the failed row', () => {
  const sentAgain = async () => {
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    return api.sendMessage.mock.calls[1]
  }
  const gone = () => waitFor(() => expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull())

  for (const [where, label, root] of [['channel', /write a message/i, null], ['thread', /write a reply/i, 'r1']] as const) {
    for (const [what, typed] of [['another, unfinished message', 'still writing: salary'], ['the failed text with more after it', 'meet at three, and bring the'], ['nothing', '']] as const) {
      it(`${where}: sends the row's own text and key when the box holds ${what}, which stays`, async () => {
        await start('a', root)
        await failToSend(label, 'meet at three')
        await screen.findByRole('button', { name: `failed in ${where}: meet at three` })
        fireEvent.change(box(label), { target: { value: typed } })
        api.sendMessage.mockResolvedValueOnce({ id: 'm9', streamSeq: 9 })
        fireEvent.click(failed(where, 'meet at three')!)
        const [, body, key] = await sentAgain()
        expect(body).toMatchObject({ bodyMd: 'meet at three' })
        expect(body).not.toHaveProperty('expectedDraft')
        expect(key).toBe(keys()[0])
        await gone()
        expect(box(label).value).toBe(typed)
      })
    }

    it(`${where}: empties the box that still holds the failed text`, async () => {
      await start('a', root)
      await failToSend(label, 'meet at three')
      await screen.findByRole('button', { name: `failed in ${where}: meet at three` })
      api.sendMessage.mockResolvedValueOnce({ id: 'm9', streamSeq: 9 })
      fireEvent.click(failed(where, 'meet at three')!)
      await sentAgain()
      await gone()
      expect(box(label).value).toBe('')
    })
  }

  it('leaves no failed row when the box sends something else instead', async () => {
    await start('a')
    await failToSend(/write a message/i, 'meet at three')
    await screen.findByRole('button', { name: 'failed in channel: meet at three' })
    api.sendMessage.mockResolvedValueOnce({ id: 'm9', streamSeq: 9 })
    await failToSend(/write a message/i, 'meet at four')
    const [, body, key] = await sentAgain()
    expect(body).toMatchObject({ bodyMd: 'meet at four' })
    expect(key).not.toBe(keys()[0])
    await gone()
  })
})

describe('text handed over to a conversation\'s box', () => {
  it('shows there, after the box was emptied for the new conversation', async () => {
    handOver(outboundTarget('u', 'w', 'a', null), 'still writing: salary')
    await start('a')
    await waitFor(() => expect(box(/write a message/i).value).toBe('still writing: salary'))
  })
})

// Whether a failed send arrived is decided by the message, not by its files alone.
describe('a message of mine shows that has the files of a failed send', () => {
  const shows = (bodyMd: string, replyToId: string | null = null) => act(async () => {
    onScreen.show([{ id: 'm9', streamSeq: 9, authorId: 'u', bodyMd, replyToId, attachments: [{ fileId: 'file0' }] }])
  })
  async function failedWithAFile(text: string) {
    await start('a')
    fireEvent.click(screen.getByRole('button', { name: /^attach write a message/i }))
    await failToSend(/write a message/i, text)
    await screen.findByRole('button', { name: `failed in channel: ${text}` })
  }

  it('takes the row and the box\'s same text when it says what the row says', async () => {
    await failedWithAFile('A')
    await shows('A')
    await waitFor(() => expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull())
    expect(box(/write a message/i).value).toBe('')
  })

  it('does so too when the server rewrote a mention\'s label', async () => {
    await failedWithAFile('hi [@Kim](penfii:user/0b7e6a2c-1111-4222-8333-ABCDEF012345)')
    await shows('hi [@](penfii:user/0b7e6a2c-1111-4222-8333-abcdef012345)')
    await waitFor(() => expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull())
  })

  it('takes only the files when it says something else: the row keeps its text, the box stays', async () => {
    await failedWithAFile('B')
    await shows('A')
    expect(screen.getByRole('button', { name: 'failed in channel: B' })).toBeTruthy()
    expect(box(/write a message/i).value).toBe('B')
    api.sendMessage.mockResolvedValueOnce({ id: 'm10', streamSeq: 10 })
    fireEvent.click(screen.getByRole('button', { name: 'failed in channel: B' }))
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    expect(api.sendMessage.mock.calls[1][1]).toMatchObject({ bodyMd: 'B', fileIds: [] })
  })
})

// A file of a failed send turns out to be attached, and the conversation is read for it.
/** Takes the file of the failed send out of a tray; the server answers that a message has it. */
async function removeAttached() {
  api.createFile.mockResolvedValue({ id: 'file0' })
  api.deleteFile.mockRejectedValue(new ApiError(409, 'file_attached', 'file is already attached'))
  const tray = renderHook(() => useFileUploads({ workspaceId: 'w', keepAs: 'tray' }), { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> })
  act(() => tray.result.current.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]))
  await waitFor(() => expect(tray.result.current.readyIds).toEqual(['file0']))
  await act(async () => { tray.result.current.remove(tray.result.current.uploads[0]!) })
}

describe('the reading for a failed send, answered after the person has gone elsewhere', () => {
  async function reading(root: string | null) {
    const label = root ? /write a reply/i : /write a message/i
    const answers: Array<(messages: unknown[]) => void> = []
    const hold = () => new Promise((resolve) => { answers.push(resolve as (messages: unknown[]) => void) })
    api.listMessages.mockImplementation(hold)
    api.listThread.mockImplementation(async () => ({ messages: await hold() }))
    const view = await start('a', root)
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^attach ${label.source}`, 'i') }))
    await failToSend(label, 'hello')
    await screen.findByRole('button', { name: `failed in ${root ? 'thread' : 'channel'}: hello` })
    await removeAttached()
    await waitFor(() => expect(answers).toHaveLength(1))
    const arrived = [{ id: 'm9', streamSeq: 9, authorId: 'u', bodyMd: 'hello', replyToId: null, attachments: [{ fileId: 'file0' }] }]
    return { view, label, answers, answer: (index: number) => act(async () => { answers[index](arrived) }) }
  }

  for (const [where, root, away] of [['another conversation', null, pane('b')], ['a closed thread', 'r1', pane('a')]] as const) {
    it(`is not applied in ${where}, and the reading is done again on the way back`, async () => {
      const t = await reading(root)
      t.view.rerender(away)
      await t.answer(0)
      t.view.rerender(pane('a', root))
      await waitFor(() => expect(t.answers).toHaveLength(2))
      expect(screen.getByRole('button', { name: /failed in/ })).toBeTruthy()
      await t.answer(1)
      await waitFor(() => expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull())
      expect(box(t.label).value).toBe('')
    })
  }
})

describe('leaving while a failed send\'s conversation is read, with the box\'s Draft stored (api\'s review)', () => {
  for (const leaveFirst of [false, true]) {
    it(`the box does not keep a message that arrived (${leaveFirst ? 'left meanwhile' : 'stayed'})`, async () => {
      // Every read that is held: a return reads again.
      const held: Array<(m: unknown[]) => void> = []
      const drafts = new Map<string, unknown>()
      api.getDraft.mockImplementation(async (kind: string, id: string) => drafts.get(kind + id) ?? null)
      api.saveDraft.mockImplementation(async (b: { contextKind: string; contextId: string; generation: string; expectedVersion?: number; payload: unknown }) => {
        const stored = { id: b.contextId, contextKind: b.contextKind, contextId: b.contextId, generation: b.generation, version: (b.expectedVersion ?? 0) + 1, payload: b.payload, updatedAt: new Date().toISOString() }
        drafts.set(b.contextKind + b.contextId, stored)
        return stored
      })
      api.closeDraft.mockImplementation(async (kind: string, id: string) => { drafts.delete(kind + id) })
      api.listMessages.mockImplementation(() => new Promise((resolve) => { held.push(resolve as (m: unknown[]) => void) }))
      const view = await start('a')
      fireEvent.click(screen.getByRole('button', { name: /^attach write a message/i }))
      await failToSend(/write a message/i, 'hello')
      await screen.findByRole('button', { name: 'failed in channel: hello' })
      await removeAttached()
      await waitFor(() => expect(api.listMessages).toHaveBeenCalled())
      if (leaveFirst) {
        view.rerender(pane('b'))
        await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
        view.rerender(pane('a'))
        await waitFor(() => expect(box(/write a message/i).value).toBe('hello'))
        view.rerender(pane('b'))
      }
      const answer = () => act(async () => { held.splice(0).forEach((resolve) => resolve([{ id: 'm9', streamSeq: 9, authorId: 'u', bodyMd: 'hello', replyToId: null, attachments: [{ fileId: 'file0' }] }])) })
      await answer()
      if (leaveFirst) {
        view.rerender(pane('a'))
        await answer()
      }
      await act(async () => { await Promise.resolve() })
      await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
      expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
      expect(box(/write a message/i).value).toBe('')
    })
  }
})

// UI-2 F5: the message can show before the box's Draft has been read; the Draft must not put the sent text back.
describe('a send that arrived before the box\'s Draft was read', () => {
  for (const [what, stored, box_] of [['the arrived text', 'it got there', ''], ['another text', 'something else', 'something else']] as const) {
    it(`leaves the box ${box_ ? 'filled' : 'empty'} when the Draft holds ${what}`, async () => {
      let read: () => void = () => undefined
      const view = await start('a')
      fireEvent.click(screen.getByRole('button', { name: /^attach write a message/i }))
      await failToSend(/write a message/i, 'it got there')
      await screen.findByRole('button', { name: 'failed in channel: it got there' })
      view.rerender(pane('b'))
      api.getDraft.mockImplementation((_kind: string, id: string) => id !== 'a' ? Promise.resolve(null) : new Promise((resolve) => {
        read = () => resolve({ id: 'd', contextKind: 'CHANNEL_COMPOSE', contextId: 'a', generation: 'g1', version: 1, payload: { body: stored }, updatedAt: new Date().toISOString() })
      }))
      view.rerender(pane('a'))
      act(() => { onScreen.show([{ authorId: 'u', bodyMd: 'it got there', replyToId: null, attachments: [{ fileId: 'file0' }] }]) })
      await act(async () => { read() })
      expect(screen.queryByRole('button', { name: /failed in/ })).toBeNull()
      expect(box(/write a message/i).value).toBe(box_)
    })
  }
})

// UI-2 O-5: a send brought back from the tab's storage looks as a live failure does, and is never dropped unseen.
describe('a failed send brought back after a reload', () => {
  const stored = (body: string) => ({ id: 'd', contextKind: 'CHANNEL_COMPOSE', contextId: 'a', generation: 'g1', version: 1, payload: { body }, updatedAt: new Date().toISOString() })
  const bring = async (draft: string | null) => {
    adoptUser('u')
    sessionStorage.setItem('penfii.outbox.v1:u', JSON.stringify([{ target: 'u/w/a/', text: 'not sent yet', idempotencyKey: 'k1', keys: [], fileIds: [], replyToId: null }]))
    api.getDraft.mockImplementation(async (_kind: string, id: string) => (id === 'a' && draft !== null ? stored(draft) : null))
    const view = await start('a')
    await screen.findByRole('button', { name: 'failed in channel: not sent yet' })
    return view
  }
  const send = () => fireEvent.click(screen.getByRole('button', { name: /^send write a message/i }))

  it.each([['no Draft', null], ['the Draft of the same text', 'not sent yet']])('is in the row and in the box with %s', async (_what, draft) => {
    await bring(draft)
    await waitFor(() => expect(box(/write a message/i).value).toBe('not sent yet'))
  })

  it('is asked about before another device\'s Draft in the box takes its place', async () => {
    await bring('from elsewhere')
    await waitFor(() => expect(box(/write a message/i).value).toBe('from elsewhere'))
    send()
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('not sent yet')
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(api.sendMessage).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'failed in channel: not sent yet' })).toBeTruthy()
    send()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove it and send' }))
    await waitFor(() => expect(api.sendMessage.mock.calls[0]?.[1]).toMatchObject({ bodyMd: 'from elsewhere' }))
  })

  it('is replaced without a question once the person has had its text in the box', async () => {
    await bring(null)
    await waitFor(() => expect(box(/write a message/i).value).toBe('not sent yet'))
    fireEvent.change(box(/write a message/i), { target: { value: 'something better' } })
    send()
    await waitFor(() => expect(api.sendMessage.mock.calls[0]?.[1]).toMatchObject({ bodyMd: 'something better' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

// PFI-241: a message leaves what is noted as unsent only when exactly that text was sent, also after its box is gone.
describe.each([
  ['message', null, /write a message/i],
  ['reply', 'r1', /write a reply/i],
] as const)('a %s whose box is gone while it is sent', (part, thread, label) => {
  it.each([
    ['succeeds', 'gone', false],
    ['succeeds after something else was typed', 'stays', true],
    ['is refused', 'stays', false],
    ['gets no answer', 'stays', false],
  ])('%s: what was typed %s', async (outcome, kept, typedSince) => {
    forgetUnsent()
    const answer: { succeed?: () => void; fail?: (cause: Error) => void } = {}
    api.sendMessage.mockImplementation(() => new Promise((resolve, reject) => {
      answer.succeed = () => resolve({ id: 'm', streamSeq: 1 })
      answer.fail = reject
    }))
    const view = await start('a', thread)
    await failToSend(label, 'typed text')
    await waitFor(() => expect(answer.succeed).toBeTruthy())
    view.unmount()
    const noted = () => unsentTexts('conversation:a').filter((entry) => entry.part === part).map((entry) => entry.text)
    expect(noted()).toEqual(['typed text'])
    if (typedSince) noteUnsent('conversation:a', part, 'typed since')
    await act(async () => {
      if (outcome.startsWith('succeeds')) answer.succeed!()
      else answer.fail!(outcome === 'is refused' ? new ApiError(404, 'not_found', 'gone') : new TypeError('Failed to fetch'))
    })
    expect(noted()).toEqual(kept === 'gone' ? [] : [typedSince ? 'typed since' : 'typed text'])
  })
})
