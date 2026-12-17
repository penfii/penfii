import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient, setRefusalHandler, setUnauthorizedHandler } from './index'

afterEach(() => {
  vi.unstubAllGlobals()
  setUnauthorizedHandler(null)
  setRefusalHandler(null)
})

function answer(code: string) {
  return vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code, message: code }), { status: 401 })))
}

describe('a 401 from a two-step verification action', () => {
  it('is an answer when the code was wrong: the session stays', async () => {
    const ended = vi.fn()
    setUnauthorizedHandler(ended)
    vi.stubGlobal('fetch', answer('mfa_code_invalid'))
    await expect(createPenfiiClient().mfaDisable('123456')).rejects.toMatchObject({ status: 401, code: 'mfa_code_invalid' })
    expect(ended).not.toHaveBeenCalled()
  })

  it('still ends the session when the session itself is gone', async () => {
    const ended = vi.fn()
    setUnauthorizedHandler(ended)
    vi.stubGlobal('fetch', answer('unauthenticated'))
    await expect(createPenfiiClient().mfaEnable('123456')).rejects.toMatchObject({ status: 401, code: 'unauthenticated' })
    expect(ended).toHaveBeenCalledTimes(1)
  })
})

describe('a write refused by an archived or trashed place (PFI-156)', () => {
  const refuse = (code: string, status = 409) => vi.fn(() => Promise.resolve(new Response(JSON.stringify({ code, message: code }), { status })))

  it('is reported once to the refusal handler, and still thrown', async () => {
    const heard = vi.fn()
    setRefusalHandler(heard)
    vi.stubGlobal('fetch', refuse('project_archived'))
    await expect(createPenfiiClient().updateTicket('t1', { expectedRevision: 1, title: 'x' }, 'key-1')).rejects.toMatchObject({ status: 409, code: 'project_archived' })
    expect(heard).toHaveBeenCalledTimes(1)
    expect(heard.mock.calls[0]?.[0]).toMatchObject({ code: 'project_archived' })
  })

  it('is not reported for a read, for another conflict, or for the lifecycle commands themselves', async () => {
    const heard = vi.fn()
    setRefusalHandler(heard)
    const client = createPenfiiClient()
    vi.stubGlobal('fetch', refuse('project_archived'))
    await expect(client.getTicket('t1')).rejects.toMatchObject({ code: 'project_archived' })
    await expect(client.projectLifecycle('p1', 'trash')).rejects.toMatchObject({ code: 'project_archived' })
    vi.stubGlobal('fetch', refuse('version_conflict'))
    await expect(client.updateTicket('t1', { expectedRevision: 1, title: 'x' }, 'key-1')).rejects.toMatchObject({ code: 'version_conflict' })
    expect(heard).not.toHaveBeenCalled()
  })
})
