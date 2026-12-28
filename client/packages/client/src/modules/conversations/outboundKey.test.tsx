import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { clearSessionMemory } from '../../app/sessionMemory'
import { ApiError } from '@penfii/api-client'
import type { Message } from '@penfii/contracts'
import { outboundDelivered, useOutboundMessage } from './useOutboundMessage'

afterEach(() => {
  cleanup()
  clearSessionMemory()
})

const extras = (fileIds: string[] = [], replyToId: string | null = null) => ({ fileIds, replyToId })

/**
 * The server refuses a key that comes back with another message (409 idempotency_conflict), so a failed send's key is
 * only for that same message: the server may have it although the answer was lost.
 */
describe('the key of a send after a failed one', () => {
  async function failedOnce() {
    const hook = renderHook(() => useOutboundMessage('t'))
    const keys: string[] = []
    const send = (text: string, more = extras(), lose = false) => act(async () => {
      await hook.result.current.submit(text, more, async (key) => {
        keys.push(key)
        if (lose) throw new Error('answer lost')
      })
    })
    await send('hello', extras(['f1']), true)
    return { send, keys, hook }
  }

  it('is the same for the same message, also with other blank space at its end', async () => {
    const { send, keys } = await failedOnce()
    await send('hello\n', extras(['f1']))
    expect(keys[1]).toBe(keys[0])
  })

  it.each([
    ['the text', 'hello there', extras(['f1'])],
    ['the files', 'hello', extras(['f1', 'f2'])],
    ['what it replies to', 'hello', extras(['f1'], 'm1')],
  ])('is a new one when %s changed, and the failed entry becomes that message', async (_what, text, more) => {
    const { send, keys, hook } = await failedOnce()
    await send(text, more, true)
    expect(keys[1]).not.toBe(keys[0])
    expect(hook.result.current.attempt).toMatchObject({ text, idempotencyKey: keys[1], phase: 'failed' })
    expect(hook.result.current.extras).toEqual(more)
    // A retry of the changed one keeps its own key, and the message after it has another.
    await send(text, more)
    expect(keys[2]).toBe(keys[1])
    await send('third', extras())
    expect(new Set(keys).size).toBe(3)
    expect(hook.result.current.attempt).toBeNull()
  })
})

describe('the keys of messages that did not get through', () => {
  it('stay with each message, so one tried before is not posted twice', async () => {
    const hook = renderHook(() => useOutboundMessage('t'))
    const keys: string[] = []
    const lose = (text: string) => act(async () => {
      await hook.result.current.submit(text, extras(), async (key) => {
        keys.push(key)
        throw new Error('answer lost')
      })
    })
    await lose('x')
    await lose('y')
    await lose('x')
    expect(keys[2]).toBe(keys[0])
    expect(keys[1]).not.toBe(keys[0])
  })
})

const message = (authorId: string, ...files: string[]) => ({ authorId, bodyMd: 'hello', replyToId: null, attachments: files.map((fileId) => ({ fileId })) }) as unknown as Message

describe('a failed send whose message turns out to be there', () => {
  async function lost(files: string[]) {
    const hook = renderHook(() => useOutboundMessage('t'))
    await act(async () => { await hook.result.current.submit('hello', extras(files), async () => { throw new Error('answer lost') }) })
    return hook
  }

  it('goes once a message of this person has all its files, and says which text it was', async () => {
    const hook = await lost(['f1', 'f2'])
    act(() => { expect(outboundDelivered('me', [message('other', 'f1', 'f2'), message('me', 'f1')])).toEqual([]) })
    expect(hook.result.current.attempt).not.toBeNull()
    act(() => { expect(outboundDelivered('me', [message('me', 'f2', 'f1')])).toEqual([{ target: 't', text: 'hello' }]) })
    expect(hook.result.current.attempt).toBeNull()
  })

  it('is not guessed at without files: its retry has the same key anyway', async () => {
    const hook = await lost([])
    act(() => { outboundDelivered('me', [message('me', 'f1')]) })
    expect(hook.result.current.attempt).not.toBeNull()
  })
})

describe('a send refused because a file is already attached', () => {
  const refused = () => new ApiError(409, 'file_attached', 'file is already attached')

  it('goes again without that file, under a key of its own', async () => {
    const hook = renderHook(() => useOutboundMessage('t'))
    const sent: Array<[string, string[]]> = []
    let done = false
    await act(async () => {
      done = await hook.result.current.submit('new words', extras(['old', 'new']), async (key, fileIds) => {
        sent.push([key, fileIds])
        if (fileIds.includes('old')) throw refused()
      }, async () => ['old'])
    })
    expect(done).toBe(true)
    expect(sent.map(([, files]) => files)).toEqual([['old', 'new'], ['new']])
    expect(sent[1]![0]).not.toBe(sent[0]![0])
    expect(hook.result.current.attempt).toBeNull()
  })

  it('stays failed when no such message is found', async () => {
    const hook = renderHook(() => useOutboundMessage('t'))
    let calls = 0
    await act(async () => {
      await hook.result.current.submit('new words', extras(['old']), async () => {
        calls += 1
        throw refused()
      }, async () => [])
    })
    expect(calls).toBe(1)
    expect(hook.result.current.attempt?.phase).toBe('failed')
  })
})
