import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

const channel = { id: 'c1', name: 'plans', visibility: 'PRIVATE', conversationId: 'c1', role: 'MEMBER' }
const answer = (body: unknown) => vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))))

describe('the member-invitation switch of a channel', () => {
  it.each([true, false])('is kept from the Space and from the answer to a change (%s)', async (allowMemberInvites) => {
    answer({ teams: [], projects: [], dms: [], channels: [{ ...channel, allowMemberInvites }] })
    expect((await createPenfiiClient().getSpace('w1')).channels[0]!.allowMemberInvites).toBe(allowMemberInvites)
    answer({ ...channel, allowMemberInvites })
    expect((await createPenfiiClient().updateChannel('c1', { allowMemberInvites })).allowMemberInvites).toBe(allowMemberInvites)
  })

  it('stays unknown when an answer does not say', async () => {
    answer(channel)
    expect('allowMemberInvites' in (await createPenfiiClient().updateChannel('c1', {}))).toBe(false)
  })
})
