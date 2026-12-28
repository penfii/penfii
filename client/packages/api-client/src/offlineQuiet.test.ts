import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient, setWriteBlocker } from './index'

afterEach(() => {
  setWriteBlocker(null)
  vi.unstubAllGlobals()
})

// UI-1-O-2: offline, only typing a chat message said a change was lost: the draft saving itself.
describe('writes the app makes by itself, while offline', () => {
  it('are refused without telling the person, unlike a write they asked for', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const told = vi.fn()
    setWriteBlocker(() => true, told)
    const client = createPenfiiClient()
    const own = [
      () => client.saveDraft({ contextKind: 'conversation', contextId: 'c', generation: 'g', payload: { text: 'hi' } as never }),
      () => client.closeDraft('conversation', 'c', 'g'),
      () => client.recordRecentVisit('DOC', 'd'),
      () => client.markConversationRead('c', { readThroughSeq: 1 } as never, 'k'),
      () => client.markThreadRead('m', { readThroughSeq: 1 } as never, 'k'),
    ]
    for (const write of own) await expect(write()).rejects.toMatchObject({ status: 0, code: 'offline' })
    expect(told).not.toHaveBeenCalled()

    await expect(client.deleteDraft('d')).rejects.toMatchObject({ code: 'offline' })
    expect(told).toHaveBeenCalledTimes(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
