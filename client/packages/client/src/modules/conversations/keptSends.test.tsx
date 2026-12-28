import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

const fileGone = vi.fn(async (_id: string) => false)
vi.mock('../../api', () => ({ api: { fileGone: (id: string) => fileGone(id), serverInfo: async () => ({ limits: { fileMaxBytes: 1000 } }), deleteFile: async () => undefined } }))

import { clearSessionMemory } from '../../app/sessionMemory'
import { adoptUser, endUserSession, KEPT_SENDS_PREFIX, onUserChangedElsewhere, purgeUserStorage } from '../../app/userBoundary'
import { useFileUploads } from '../files/useFileUploads'
import { outboundTarget, useOutboundMessage } from './useOutboundMessage'

// UI-2 O-5: a failed or unanswered send is the person's typed text; it outlives the session that ends by itself.
const target = outboundTarget('me', 'w', 'c', null)
const extras = { fileIds: ['f1'], replyToId: 'm1' }
const open = (at = target) => renderHook(() => useOutboundMessage(at))
/** The session ends by itself (or the page is loaded again): memory goes, storage stays. */
const sessionEnds = () => { cleanup(); clearSessionMemory() }

afterEach(() => {
  sessionEnds()
  sessionStorage.clear()
  localStorage.clear()
})

async function send(view: ReturnType<typeof open>, text: string, execute: (key: string) => Promise<void>) {
  await act(async () => { await view.result.current.submit(text, extras, execute) })
}
const lost = async () => { throw new Error('answer lost') }

describe('a failed send after the session ended by itself', () => {
  it('is there again with its text, files, reply target and key, and nothing is sent by itself', async () => {
    const keys: string[] = []
    const first = open()
    await send(first, 'hello', async (key) => { keys.push(key); throw new Error('down') })
    sessionEnds()
    const again = open()
    expect(again.result.current.attempt).toMatchObject({ phase: 'failed', text: 'hello', idempotencyKey: keys[0] })
    expect(again.result.current.extras).toEqual(extras)
    expect(again.result.current.sameAsArrived('hello')).toEqual(extras)
    await send(again, 'hello', async (key) => { keys.push(key) })
    expect(keys).toEqual([keys[0], keys[0]])
    sessionEnds()
    expect(open().result.current.attempt).toBeNull()
  })

  it('comes back as a failed one when its answer was not there yet, and the late answer changes nothing', async () => {
    let answer: () => void = () => undefined
    const view = open()
    let sent: Promise<boolean> = Promise.resolve(false)
    act(() => { sent = view.result.current.submit('slow', extras, () => new Promise<void>((resolve) => { answer = resolve })) })
    sessionEnds()
    await act(async () => { answer(); await sent })
    expect(open().result.current.attempt).toMatchObject({ phase: 'failed', text: 'slow' })
  })

  it('is not read back by a screen that is still there while the session ends', async () => {
    adoptUser('me')
    const view = open()
    await send(view, 'still mounted', lost)
    act(() => endUserSession(new QueryClient(), { forget: false }))
    view.rerender()
    expect(view.result.current.attempt).toBeNull()
    act(() => { adoptUser('me') })
    view.rerender()
    expect(view.result.current.attempt).toMatchObject({ text: 'still mounted' })
  })

  it('is nobody else\'s: not shown to another person, and gone when one signs in', async () => {
    await send(open(), 'private', lost)
    sessionEnds()
    expect(open(outboundTarget('other', 'w', 'c', null)).result.current.attempt).toBeNull()
    sessionEnds()
    // Another tab signed them in already, so this one does not see the person change.
    localStorage.setItem('penfii.lastUserId', 'other')
    adoptUser('other')
    expect(Object.keys(sessionStorage).filter((key) => key.startsWith(KEPT_SENDS_PREFIX))).toEqual([])
  })

  it('goes with a sign-out', async () => {
    await send(open(), 'bye', lost)
    sessionEnds()
    purgeUserStorage()
    expect(open().result.current.attempt).toBeNull()
  })
})

describe('what is kept in the tab', () => {
  it('keeps the time of the first try under its key', async () => {
    const view = open()
    await send(view, 'old', lost)
    const since = view.result.current.attempt?.since
    expect(since).toBeTypeOf('number')
    await send(view, 'old', lost)
    sessionEnds()
    expect(open().result.current.attempt?.since).toBe(since)
  })

  it('goes at once when another tab signs somebody else in', () => {
    sessionStorage.setItem(`${KEPT_SENDS_PREFIX}me`, '[]')
    const stop = onUserChangedElsewhere(() => undefined)
    window.dispatchEvent(new StorageEvent('storage', { key: 'penfii.lastUserId', newValue: 'other' }))
    stop()
    expect(sessionStorage.getItem(`${KEPT_SENDS_PREFIX}me`)).toBeNull()
  })

  it('leaves no older list behind when the storage is full', async () => {
    const view = open()
    await send(view, 'first', lost)
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    await send(view, 'first', async () => undefined)
    await send(view, 'second', lost)
    full.mockRestore()
    expect(sessionStorage.getItem(`${KEPT_SENDS_PREFIX}me`)).toBeNull()
  })
})

describe('a send refused because a file of it is no longer on the server', () => {
  it('says so and goes without it', async () => {
    const view = open()
    fileGone.mockResolvedValueOnce(true)
    await act(async () => { await view.result.current.submit('see this', extras, async () => { throw new ApiError(400, 'validation', 'file is not available') }) })
    expect(view.result.current.attempt).toMatchObject({ phase: 'failed', swept: 1 })
    expect(view.result.current.extras).toEqual({ fileIds: [], replyToId: 'm1' })
  })
})

// G1: the row's files are cards of the box again, as after a live failure; the box sends what its cards hold.
describe('the files of a brought-back send', () => {
  const stored = (tray: unknown[], fileIds: string[]) => sessionStorage.setItem(`${KEPT_SENDS_PREFIX}me`,
    JSON.stringify([{ target, text: 'with files', idempotencyKey: 'k1', keys: [], fileIds, replyToId: null, tray }]))
  const card = (fileId: string | null, filename: string) => ({ fileId, filename, byteSize: 3, mime: 'text/plain' })
  const openWithTray = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return renderHook(() => ({ send: useOutboundMessage(target), tray: useFileUploads({ workspaceId: 'w', keepAs: target }) }), {
      wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    })
  }

  it('are finished cards, and an upload that had not ended is named', () => {
    stored([card('f1', 'a.txt'), card(null, 'half.txt')], ['f1'])
    const view = openWithTray()
    expect(view.result.current.tray.readyIds).toEqual(['f1'])
    expect(view.result.current.tray.uploads.map((item) => [item.filename, item.failure])).toEqual([['a.txt', null], ['half.txt', 'lost']])
  })

  it('say so when the server no longer has one, which then leaves the send', async () => {
    fileGone.mockImplementation(async (id) => id === 'f2')
    stored([card('f1', 'a.txt'), card('f2', 'old.txt')], ['f1', 'f2'])
    const view = openWithTray()
    await waitFor(() => expect(view.result.current.tray.uploads[1]).toMatchObject({ filename: 'old.txt', failure: 'swept', fileId: null }))
    expect(view.result.current.send.extras?.fileIds).toEqual(['f1'])
    expect(view.result.current.send.attempt?.swept).toBe(1)
    fileGone.mockResolvedValue(false)
  })

  it('are kept as the cards change after the send failed', async () => {
    stored([card('f1', 'a.txt'), card(null, 'half.txt')], ['f1'])
    const view = openWithTray()
    act(() => view.result.current.tray.remove(view.result.current.tray.uploads[1]))
    expect(JSON.parse(sessionStorage.getItem(`${KEPT_SENDS_PREFIX}me`) ?? '[]')[0].tray).toEqual([card('f1', 'a.txt')])
  })
})

// H1: the check of a brought-back row's files can answer while that row is being sent again.
describe('a file check that answers while the row is being sent', () => {
  it.each(['sent', 'refused'] as const)('leaves no row sending for good when it is %s', async (outcome) => {
    sessionStorage.setItem(`${KEPT_SENDS_PREFIX}me`, JSON.stringify([{ target, text: 'see', idempotencyKey: 'k', keys: [], fileIds: ['f1'], replyToId: null }]))
    let head: (gone: boolean) => void = () => undefined
    fileGone.mockImplementationOnce(() => new Promise<boolean>((resolve) => { head = resolve }))
    const view = open()
    let done: () => void = () => undefined
    let fail: (cause: unknown) => void = () => undefined
    let sent: Promise<boolean> = Promise.resolve(false)
    act(() => { sent = view.result.current.submit('see', { fileIds: ['f1'], replyToId: null }, () => new Promise<void>((resolve, reject) => { done = resolve; fail = reject })) })
    await act(async () => { head(true) })
    await act(async () => {
      if (outcome === 'sent') done()
      else fail(new ApiError(400, 'validation', 'file is not available'))
      await sent
    })
    if (outcome === 'sent') expect(view.result.current.attempt).toBeNull()
    else expect(view.result.current.attempt?.phase).toBe('failed')
  })

  it('applies what it heard to the row when that send fails for another reason', async () => {
    sessionStorage.setItem(`${KEPT_SENDS_PREFIX}me`, JSON.stringify([{ target, text: 'see', idempotencyKey: 'k', keys: [], fileIds: ['f1'], replyToId: null }]))
    let head: (gone: boolean) => void = () => undefined
    fileGone.mockImplementationOnce(() => new Promise<boolean>((resolve) => { head = resolve }))
    const view = open()
    let fail: (cause: unknown) => void = () => undefined
    let sent: Promise<boolean> = Promise.resolve(false)
    act(() => { sent = view.result.current.submit('see', { fileIds: ['f1'], replyToId: null }, () => new Promise<void>((_resolve, reject) => { fail = reject })) })
    await act(async () => { head(true) })
    await act(async () => { fail(new Error('down')); await sent })
    expect(view.result.current.attempt).toMatchObject({ phase: 'failed', swept: 1 })
    expect(view.result.current.extras?.fileIds).toEqual([])
  })
})
