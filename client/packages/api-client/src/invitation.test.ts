import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
})

function answer(body: unknown) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status: 201 }))))
}

const created = { id: 'i1', email: 'a@example.com', role: 'MEMBER', expiresAt: '2026-12-10T00:00:00Z', reissued: false, emailStatus: 'SENT' }

describe('the answer to creating an invitation', () => {
  it('keeps the role, the expiry and a known reason for having no link', async () => {
    answer({ ...created, linkProblem: 'public_url_loopback' })
    await expect(createPenfiiClient().createInvitation('w1', { email: 'a@example.com', role: 'MEMBER' })).resolves.toMatchObject({
      role: 'MEMBER',
      expiresAt: '2026-12-10T00:00:00Z',
      linkProblem: 'public_url_loopback',
    })
  })

  it('drops a reason it does not know', async () => {
    answer({ ...created, linkProblem: 'something_new' })
    const invitation = await createPenfiiClient().createInvitation('w1', { email: 'a@example.com', role: 'MEMBER' })
    expect(invitation).not.toHaveProperty('linkProblem')
  })

  it('keeps a delivery that is still on its way, not reading it as "no e-mail"', async () => {
    answer({ ...created, emailStatus: 'PENDING' })
    const invitation = await createPenfiiClient().createInvitation('w1', { email: 'a@example.com', role: 'MEMBER' })
    expect(invitation.emailStatus).toBe('PENDING')
  })

  it.each(['role', 'expiresAt'])('is refused as an invalid answer when %s is missing', async (field) => {
    answer({ ...created, [field]: undefined })
    await expect(createPenfiiClient().createInvitation('w1', { email: 'a@example.com', role: 'MEMBER' })).rejects.toMatchObject({
      code: 'invalid_response',
    })
  })
})
