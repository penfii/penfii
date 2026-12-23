import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

// The Space names whom to ask about a Project the person is not in (PFI-243 C).
const project = { id: 'p1', name: 'Plans', teamIds: [], participating: false }
const contact = { userId: 'u1', displayName: 'Mina', hasAvatar: true }

async function listed(joinContacts?: unknown) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ teams: [], channels: [], dms: [], projects: [{ ...project, ...(joinContacts === undefined ? {} : { joinContacts }) }] }), { status: 200 }))))
  return (await createPenfiiClient().getSpace('w1')).projects[0]!
}

describe('the contacts of a Project the person is not in', () => {
  it.each([
    ['with and without a picture', [contact, { userId: 'u2', displayName: 'Joon', hasAvatar: false }]],
    ['an empty list', []],
  ])('are passed on: %s', async (_name, contacts) => {
    const joinContacts = { contactScope: 'PROJECT_ADMINS', contacts }
    expect((await listed(joinContacts)).joinContacts).toEqual(joinContacts)
  })

  it.each([
    ['nothing', undefined],
    ['another scope', { contactScope: 'EVERYONE', contacts: [contact] }],
    ['no list', { contactScope: 'PROJECT_ADMINS' }],
    ['a contact without a name', { contactScope: 'PROJECT_ADMINS', contacts: [contact, { userId: 'u3', hasAvatar: false }] }],
    ['a contact without an id', { contactScope: 'PROJECT_ADMINS', contacts: [{ displayName: 'x', hasAvatar: false }] }],
  ])('are left out when the answer holds %s', async (_name, joinContacts) => {
    expect((await listed(joinContacts)).joinContacts).toBeUndefined()
  })
})
