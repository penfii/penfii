import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ serverInfo: vi.fn(), createFile: vi.fn(), deleteFile: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('../files/upload', () => ({ putFile: () => ({ done: Promise.resolve({ state: 'AVAILABLE', mime: 'text/plain' }), abort: () => undefined }), UploadHttpError: class extends Error {} }))

import { clearSessionMemory } from '../../app/sessionMemory'
import { useFileUploads } from '../files/useFileUploads'
import { outboundRead, useOutboundMessage } from './useOutboundMessage'

api.serverInfo.mockResolvedValue({ limits: { fileMaxBytes: 1000 } })
api.createFile.mockResolvedValue({ id: 'f1' })
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>

afterEach(() => {
  cleanup()
  clearSessionMemory()
  api.deleteFile.mockReset()
})

const refusal = (status: number, code: string) => new ApiError(status, code, code)

/** A composer with one stored file, and a send of it that failed. */
async function failedSend() {
  const view = renderHook(() => ({ files: useFileUploads({ workspaceId: 'w', keepAs: 'p' }), outbound: useOutboundMessage('p') }), { wrapper })
  act(() => view.result.current.files.addFiles([new File(['x'], 'a.txt', { type: 'text/plain' })]))
  await waitFor(() => expect(view.result.current.files.readyIds).toEqual(['f1']))
  const keys: string[] = []
  const submit = (fileIds: string[]) => view.result.current.outbound.submit('meet', { fileIds, replyToId: null }, async (key) => {
    keys.push(key)
    if (keys.length === 1) throw new Error('down')
  })
  await act(() => submit(['f1']))
  const remove = () => act(async () => { view.result.current.files.remove(view.result.current.files.uploads[0]) })
  return { view, keys, submit, remove }
}

describe('a file taken out of the tray after its send failed', () => {
  for (const [what, answer] of [['is deleted', () => Promise.resolve()], ['was gone already', () => Promise.reject(refusal(404, 'not_found'))]] as const) {
    it(`leaves the tray and the send when it ${what}`, async () => {
      const t = await failedSend()
      api.deleteFile.mockImplementation(answer)
      await t.remove()
      expect(t.view.result.current.files.uploads).toEqual([])
      expect(t.view.result.current.outbound.extras?.fileIds).toEqual([])
    })
  }

  it('leaves the tray only when the message had arrived with it: Send again keeps its file and its key', async () => {
    const t = await failedSend()
    api.deleteFile.mockRejectedValue(refusal(409, 'file_attached'))
    await t.remove()
    expect(t.view.result.current.files.uploads).toEqual([])
    expect(t.view.result.current.outbound.extras?.fileIds).toEqual(['f1'])
    act(() => outboundRead('p'))
    await act(() => t.submit(['f1']))
    expect(t.keys[1]).toBe(t.keys[0])
  })

  for (const [what, error] of [['no answer', new TypeError('Failed to fetch')], ['a server error', refusal(503, 'db_unavailable')]] as const) {
    it(`stays and says so after ${what}`, async () => {
      const t = await failedSend()
      api.deleteFile.mockRejectedValue(error)
      await t.remove()
      expect(t.view.result.current.files.uploads).toMatchObject([{ removal: 'failed' }])
      expect(t.view.result.current.outbound.extras?.fileIds).toEqual(['f1'])
    })
  }

  it('holds the message back until the server has answered', async () => {
    const t = await failedSend()
    let answer: () => void = () => undefined
    api.deleteFile.mockImplementation(() => new Promise<void>((resolve) => { answer = resolve }))
    await t.remove()
    expect(t.view.result.current.outbound.held).toBe(true)
    await act(async () => { expect(await t.submit(['f1'])).toBe(false) })
    expect(t.keys).toHaveLength(1)
    await act(async () => { answer() })
    expect(t.view.result.current.outbound.held).toBe(false)
  })
})

describe('a file of the failed send that turns out to be attached', () => {
  async function attached() {
    const t = await failedSend()
    api.deleteFile.mockRejectedValue(refusal(409, 'file_attached'))
    await t.remove()
    return t
  }

  it('holds the message until the conversation has been read for it', async () => {
    const t = await attached()
    expect(t.view.result.current.outbound.reading).toBe(true)
    await act(async () => { expect(await t.submit(['f1'])).toBe(false) })
    expect(t.keys).toHaveLength(1)
  })

  it('leaves the row\'s files and key for the same text when the reading did not settle it', async () => {
    const t = await attached()
    act(() => outboundRead('p'))
    expect(t.view.result.current.outbound.sameAsArrived('meet ')).toEqual({ fileIds: ['f1'], replyToId: null })
    expect(t.view.result.current.outbound.sameAsArrived('meet later')).toBeNull()
  })
})
