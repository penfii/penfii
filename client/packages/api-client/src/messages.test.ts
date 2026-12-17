import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

const root = { id: 'm1', streamSeq: 1, authorId: 'u1', authorDisplayName: 'A', version: 1, bodyMd: 'hi', createdAt: '2026-12-17T06:00:00Z', replyCount: 2 }

describe('a message of a conversation page', () => {
  it('keeps the time of the last reply of a thread root (PFI-162)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ items: [{ ...root, lastReplyAt: '2026-12-17T06:06:19Z' }, { ...root, id: 'm2', streamSeq: 2, replyCount: 0 }] }), { status: 200 }))))
    const [withReplies, without] = await createPenfiiClient().listMessages('c1', { limit: 50 })
    expect(withReplies).toMatchObject({ replyCount: 2, lastReplyAt: '2026-12-17T06:06:19Z' })
    expect(without!.lastReplyAt).toBeNull()
  })
})
