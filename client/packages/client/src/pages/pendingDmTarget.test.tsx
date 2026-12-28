import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { useFileUploads } from '../modules/files/useFileUploads'
import { createElement } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn(), serverInfo: vi.fn(), createDm: vi.fn(), sendMessage: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn() }))
vi.mock('../modules/files/upload', () => ({ putFile: () => ({ done: Promise.resolve({ state: 'AVAILABLE', mime: 'text/plain' }), abort: () => undefined }), UploadHttpError: class extends Error {} }))
vi.mock('../api', () => ({ api }))
vi.mock('../modules/identity', () => ({ useSession: () => ({ data: { id: 'me', displayName: 'Me' }, isPending: false }) }))
vi.mock('../modules/conversations', () => ({
  Composer: ({ value, onChange, onSend }: { value: string; onChange: (v: string) => void; onSend: (ids: string[]) => void }) => createElement('div', null,
    createElement('textarea', { 'aria-label': 'box', value, onChange: (e: { target: { value: string } }) => onChange(e.target.value) }),
    createElement('button', { onClick: () => onSend([]) }, 'send'),
    createElement('button', { onClick: () => onSend(['file0']) }, 'send the file')),
}))

import { I18nProvider } from '../i18n/I18nProvider'
import { PendingDmPage } from './PendingDmPage'
import { clearSessionMemory } from '../app/sessionMemory'
import { outboundTarget, takeHandedOver } from '../modules/conversations/useOutboundMessage'

afterEach(() => {
  cleanup()
  clearSessionMemory()
  vi.clearAllMocks()
})

function open() {
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.serverInfo.mockResolvedValue({ limits: { messageBodyMaxBytes: 65536 } })
  api.createDm.mockResolvedValue({ conversationId: 'dm-a' })
  const router = createMemoryRouter(
    [{ path: '/w/:workspaceId/dm/new', element: <PendingDmPage /> }, { path: '/w/:workspaceId/c/:id', element: <p>conversation</p> }],
    { initialEntries: ['/w/w/dm/new?users=a'] },
  )
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
  return router
}
const box = () => screen.getByRole('textbox', { name: 'box' }) as HTMLTextAreaElement
function send(text: string) {
  fireEvent.change(box(), { target: { value: text } })
  fireEvent.click(screen.getByRole('button', { name: 'send' }))
}

/** The page is reused when the person picks someone else: what was written for one person is not the next one's. */
describe('a DM that has not started yet', () => {
  it('neither keeps the text for another recipient nor takes the person back when a slow send ends', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
    api.serverInfo.mockResolvedValue({ limits: { messageBodyMaxBytes: 65536 } })
    api.createDm.mockResolvedValue({ conversationId: 'dm-a' })
    let answer: () => void = () => undefined
    api.sendMessage.mockImplementation(() => new Promise<void>((resolve) => { answer = resolve }))
    const router = createMemoryRouter(
      [{ path: '/w/:workspaceId/dm/new', element: <PendingDmPage /> }, { path: '/w/:workspaceId/c/:id', element: <p>conversation</p> }],
      { initialEntries: ['/w/w/dm/new?users=a'] },
    )
    render(<QueryClientProvider client={new QueryClient()}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
    const box = () => screen.getByRole('textbox', { name: 'box' }) as HTMLTextAreaElement
    fireEvent.change(box(), { target: { value: 'only for a' } })
    fireEvent.click(screen.getByRole('button', { name: 'send' }))
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled())
    await act(() => router.navigate('/w/w/dm/new?users=b'))
    expect(box().value).toBe('')
    await act(async () => { answer() })
    expect(router.state.location.search).toBe('?users=b')
  })
})

describe('a new direct message that is still being sent when the page is left', () => {
  async function leaveWhileSending() {
    let fail: (cause: Error) => void = () => undefined
    let answer: () => void = () => undefined
    api.sendMessage.mockImplementationOnce(() => new Promise<void>((resolve, reject) => { answer = () => resolve(); fail = reject }))
    const router = open()
    send('only for a')
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled())
    await act(() => router.navigate('/w/w/dm/new?users=b'))
    return { router, answer: () => act(async () => { answer() }), fail: () => act(async () => { fail(new Error('down')) }) }
  }
  const row = () => screen.queryByRole('button', { name: /again|retry|다시/i })

  it('waits at that recipient with Send again when it fails, and nowhere else', async () => {
    const left = await leaveWhileSending()
    await left.fail()
    expect(row()).toBeNull()
    await act(() => left.router.navigate('/w/w/dm/new?users=a'))
    // As a live failure looks: the row, and its text in the box.
    expect(row()).toBeTruthy()
    expect(box().value).toBe('only for a')
    api.sendMessage.mockResolvedValueOnce({})
    fireEvent.click(row()!)
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    expect(api.sendMessage.mock.calls[1][1]).toMatchObject({ bodyMd: 'only for a' })
    expect(api.sendMessage.mock.calls[1][2]).toBe(api.sendMessage.mock.calls[0][2])
  })

  it('leaves nothing anywhere when it gets through', async () => {
    const left = await leaveWhileSending()
    await left.answer()
    await act(() => left.router.navigate('/w/w/dm/new?users=a'))
    expect(screen.queryByText('only for a')).toBeNull()
    expect(box().value).toBe('')
  })
})

describe('Send again on a new direct message that failed', () => {
  async function failed() {
    api.sendMessage.mockRejectedValueOnce(new Error('down'))
    const router = open()
    send('meet at three')
    await screen.findByRole('button', { name: /again|retry|다시/i })
    fireEvent.change(box(), { target: { value: 'still writing: salary' } })
    return router
  }

  it('sends the row\'s text and hands what else was typed to the conversation', async () => {
    const router = await failed()
    api.sendMessage.mockResolvedValueOnce({})
    fireEvent.click(screen.getByRole('button', { name: /again|retry|다시/i }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/w/w/c/dm-a'))
    expect(api.sendMessage.mock.calls[1][1]).toMatchObject({ bodyMd: 'meet at three' })
    expect(takeHandedOver(outboundTarget('me', 'w', 'dm-a', null))).toBe('still writing: salary')
  })

  it('keeps what else was typed in the box when it fails again', async () => {
    await failed()
    api.sendMessage.mockRejectedValueOnce(new Error('down'))
    fireEvent.click(screen.getByRole('button', { name: /again|retry|다시/i }))
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    expect(api.sendMessage.mock.calls[1][1]).toMatchObject({ bodyMd: 'meet at three' })
    await screen.findByRole('button', { name: /again|retry|다시/i })
    expect(box().value).toBe('still writing: salary')
  })
})

describe('text typed on while a new direct message is being sent', () => {
  async function sending() {
    let answer: () => void = () => undefined
    api.sendMessage.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = () => resolve() }))
    const router = open()
    send('meet at three')
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalled())
    return { router, answer: () => act(async () => { answer() }) }
  }
  const theirs = () => outboundTarget('me', 'w', 'dm-a', null)

  it('reaches the conversation\'s box without the part that was sent', async () => {
    const slow = await sending()
    fireEvent.change(box(), { target: { value: 'meet at three and bring the keys' } })
    await slow.answer()
    await waitFor(() => expect(slow.router.state.location.pathname).toBe('/w/w/c/dm-a'))
    expect(takeHandedOver(theirs())).toBe(' and bring the keys')
  })

  it('is brought nowhere once the session has ended, also when the same person is signed in again', async () => {
    const slow = await sending()
    fireEvent.change(box(), { target: { value: 'private words' } })
    clearSessionMemory()
    await slow.answer()
    expect(takeHandedOver(theirs())).toBeUndefined()
  })
})

describe('the reading for a failed new direct message, answered for other people than the page now shows', () => {
  it('is done again on the way back', async () => {
    api.sendMessage.mockRejectedValueOnce(new Error('down'))
    const router = open()
    fireEvent.change(box(), { target: { value: 'hello' } })
    fireEvent.click(screen.getByRole('button', { name: 'send the file' }))
    await screen.findByRole('button', { name: /again|retry|다시/i })
    const held: Array<(space: unknown) => void> = []
    api.getSpace.mockImplementation(() => new Promise((resolve) => { held.push(resolve) }))
    api.createFile.mockResolvedValue({ id: 'file0' })
    api.deleteFile.mockRejectedValue(new ApiError(409, 'file_attached', 'file is already attached'))
    const tray = renderHook(() => useFileUploads({ workspaceId: 'w', keepAs: 'tray' }), { wrapper: ({ children }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider> })
    act(() => tray.result.current.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]))
    await waitFor(() => expect(tray.result.current.readyIds).toEqual(['file0']))
    await act(async () => { tray.result.current.remove(tray.result.current.uploads[0]!) })
    await waitFor(() => expect(held).toHaveLength(1))
    const answer = () => act(async () => { held.splice(0).forEach((resolve) => resolve({ teams: [], projects: [], channels: [], dms: [] })) })
    await act(() => router.navigate('/w/w/dm/new?users=b'))
    await answer()
    await act(() => router.navigate('/w/w/dm/new?users=a'))
    // Still unread for these people: nothing of it goes out until the list has answered, asked for once more.
    await waitFor(() => expect(held.length).toBeGreaterThan(0))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'send the file' })) })
    expect(api.sendMessage).toHaveBeenCalledTimes(1)
    await answer()
    // The list has no such conversation: from here the same text goes with its file and key.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'send the file' })) })
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2))
    expect(api.sendMessage.mock.calls[1][2]).toBe(api.sendMessage.mock.calls[0][2])
  })
})
