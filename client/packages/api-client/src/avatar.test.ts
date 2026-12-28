import { afterEach, expect, it, vi } from 'vitest'
import { createPenfiiClient } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

const answer = (body: unknown) => vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }))))

// PFI-272: the photo's address names the version, so the version must come through both reads that draw a person.
it('passes a photo\'s version on, for the signed-in person and for the people list', async () => {
  answer({ id: 'u1', displayName: 'Mina', hasAvatar: true, avatarRevision: 3 })
  expect((await createPenfiiClient().me()).avatarRevision).toBe(3)
  answer({ items: [{ userId: 'u1', hasAvatar: true, avatarRevision: 3 }, { userId: 'u2', hasAvatar: true }] })
  const people = await createPenfiiClient().listPeople('w1')
  expect(people.map((person) => person.avatarRevision)).toEqual([3, undefined])
})
