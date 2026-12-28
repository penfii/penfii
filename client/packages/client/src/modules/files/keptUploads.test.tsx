import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ serverInfo: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('./upload', () => ({ putFile: () => ({ done: Promise.resolve({ state: 'AVAILABLE', mime: 'text/plain' }), abort: () => undefined }), UploadHttpError: class extends Error {} }))

import { clearSessionMemory } from '../../app/sessionMemory'
import { forgetSentUploads, moveUploads, useFileUploads } from './useFileUploads'

api.serverInfo.mockResolvedValue({ limits: { fileMaxBytes: 1000 } })
api.createFile.mockResolvedValue({ id: 'f1' })
api.deleteFile.mockResolvedValue(undefined)

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
const composer = (keepAs: string) => renderHook(() => useFileUploads({ workspaceId: 'w', keepAs }), { wrapper })

afterEach(() => {
  cleanup()
  clearSessionMemory()
  api.deleteFile.mockClear()
  api.createFile.mockReset().mockResolvedValue({ id: 'f1' })
})

async function attachAndLeave(keepAs: string) {
  const first = composer(keepAs)
  act(() => first.result.current.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]))
  await waitFor(() => expect(first.result.current.readyIds).toEqual(['f1']))
  first.unmount()
}

/** A composer that is left keeps its finished attachments for its own place, and only for it. */
describe('attachments of a composer that was left', () => {
  it('are there when it is come back to, not deleted and not in another place', async () => {
    await attachAndLeave('a')
    expect(api.deleteFile).not.toHaveBeenCalled()
    expect(composer('b').result.current.readyIds).toEqual([])
    expect(composer('a').result.current.readyIds).toEqual(['f1'])
  })

  it('go once they were sent, and when the session ends', async () => {
    await attachAndLeave('a')
    forgetSentUploads(['f1'])
    expect(composer('a').result.current.readyIds).toEqual([])
    await attachAndLeave('a')
    clearSessionMemory()
    expect(composer('a').result.current.readyIds).toEqual([])
  })
})

describe('attachments of a composer that is on screen at sign-out', () => {
  it('are not kept by its closing, which comes after the clear', async () => {
    const open = composer('a')
    act(() => open.result.current.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]))
    await waitFor(() => expect(open.result.current.readyIds).toEqual(['f1']))
    // The order of a sign-out: the session's memory is cleared, then the screens go.
    clearSessionMemory()
    open.unmount()
    expect(composer('a').result.current.readyIds).toEqual([])
  })
})

describe('a form that is closed with files on the way', () => {
  const attach = async (options: { keepAs?: string; busy?: boolean }) => {
    const form = renderHook((props: typeof options) => useFileUploads({ workspaceId: 'w', ...props }), { wrapper, initialProps: { keepAs: options.keepAs } as typeof options })
    act(() => form.result.current.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]))
    await waitFor(() => expect(form.result.current.readyIds).toEqual(['f1']))
    form.rerender(options)
    return form
  }

  it('deletes nothing of what it is sending', async () => {
    const form = await attach({ busy: true })
    form.unmount()
    expect(api.deleteFile).not.toHaveBeenCalled()
  })

  it('still deletes what was never sent', async () => {
    const form = await attach({ busy: false })
    form.unmount()
    expect(api.deleteFile).toHaveBeenCalledWith('f1')
  })

  it('brings back a file that was still uploading as one to retry, where the place keeps files', async () => {
    api.createFile.mockReturnValueOnce(new Promise(() => undefined))
    const first = composer('a')
    act(() => first.result.current.addFiles([new File(['x'], 'slow.txt', { type: 'text/plain' })]))
    first.unmount()
    expect(composer('a').result.current.uploads).toMatchObject([{ filename: 'slow.txt', phase: 'failed', failure: 'left', fileId: null }])
  })
})

/** The uploads live in one store: a composer shows its place's entry and writes nothing back when it closes. */
describe('a composer that is on screen while its place changes', () => {
  const add = (form: ReturnType<typeof composer>, name = 'a.txt') => act(() => form.result.current.addFiles([new File(['x'], name, { type: 'text/plain' })]))

  it('does not bring back, as it closes, what was sent meanwhile', async () => {
    const pending = composer('new')
    add(pending)
    await waitFor(() => expect(pending.result.current.readyIds).toEqual(['f1']))
    act(() => forgetSentUploads(['f1']))
    expect(pending.result.current.uploads).toEqual([])
    pending.unmount()
    act(() => moveUploads('new', 'dm'))
    expect(composer('dm').result.current.uploads).toEqual([])
  })

  it('shows what another place brings while it is open, and keeps it when it closes', async () => {
    await attachAndLeave('new')
    const dm = composer('dm')
    act(() => moveUploads('new', 'dm'))
    expect(dm.result.current.readyIds).toEqual(['f1'])
    dm.unmount()
    expect(composer('dm').result.current.readyIds).toEqual(['f1'])
    expect(api.deleteFile).not.toHaveBeenCalled()
  })

  it('keeps an upload going while any form of the place shows it', async () => {
    api.createFile.mockReturnValueOnce(new Promise(() => undefined))
    const one = composer('two')
    const other = composer('two')
    add(one, 'slow.txt')
    expect(other.result.current.uploads).toMatchObject([{ phase: 'uploading' }])
    one.unmount()
    expect(other.result.current.uploads).toMatchObject([{ phase: 'uploading' }])
    other.unmount()
    expect(composer('two').result.current.uploads).toMatchObject([{ phase: 'failed', failure: 'left' }])
  })

  it('can retry a cut-off upload while the first request for it is still unanswered', async () => {
    api.createFile.mockReturnValueOnce(new Promise(() => undefined))
    const first = composer('again')
    add(first)
    await waitFor(() => expect(api.createFile).toHaveBeenCalled())
    first.unmount()
    const back = composer('again')
    act(() => back.result.current.retry(back.result.current.uploads[0]!))
    await waitFor(() => expect(back.result.current.readyIds).toEqual(['f1']))
  })
})
