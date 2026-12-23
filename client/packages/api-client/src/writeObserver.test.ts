import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPenfiiClient, setWriteObserver } from './index'

afterEach(() => {
  setWriteObserver(null)
  vi.unstubAllGlobals()
})

function headersOf(fetchMock: ReturnType<typeof vi.fn>, call = 0): Headers {
  return (fetchMock.mock.calls[call] as unknown as [string, RequestInit])[1].headers as Headers
}

describe('the mark of a write (X-Penfii-Write-Id)', () => {
  it('is sent only while somebody observes the writes, and never on a read', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}', { status: 200 })))
    vi.stubGlobal('fetch', fetchMock)
    const client = createPenfiiClient()
    await client.updateSprint('s1', { expectedVersion: 1, goal: 'G' })
    expect(headersOf(fetchMock, 0).has('X-Penfii-Write-Id')).toBe(false)

    const seen: string[] = []
    setWriteObserver({ sent: (id) => seen.push(`sent ${id}`), settled: (id) => seen.push(`settled ${id}`) })
    await client.serverInfo()
    expect(headersOf(fetchMock, 1).has('X-Penfii-Write-Id')).toBe(false)
    await client.updateSprint('s1', { expectedVersion: 1, goal: 'G' })
    const mark = headersOf(fetchMock, 2).get('X-Penfii-Write-Id')
    expect(mark).toMatch(/^[0-9a-f-]{36}$/)
    expect(seen).toEqual([`sent ${mark}`, `settled ${mark}`])
    await client.updateSprint('s1', { expectedVersion: 2, goal: 'H' })
    expect(headersOf(fetchMock, 3).get('X-Penfii-Write-Id'), 'each write its own mark').not.toBe(mark)
  })

  it('is settled once the answer is in, before the caller goes on, also when the write failed', async () => {
    let answer: (response: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answer = resolve })))
    const seen: string[] = []
    setWriteObserver({ sent: () => seen.push('sent'), settled: () => seen.push('settled') })
    const write = createPenfiiClient().updateSprint('s1', { expectedVersion: 1, goal: 'G' }).then(
      () => seen.push('caller goes on'),
      () => seen.push('caller sees the failure'),
    )
    await Promise.resolve()
    expect(seen).toEqual(['sent'])
    answer(new Response('{"code":"version_conflict","message":"x"}', { status: 409 }))
    await write
    expect(seen).toEqual(['sent', 'settled', 'caller sees the failure'])
  })

  // A write with no answer may still be carried out by the server: the observer must not take it for done.
  it.each([
    ['a success', () => Promise.resolve(new Response('{}', { status: 200 })), true],
    ['a refusal', () => Promise.resolve(new Response('{"code":"forbidden","message":"x"}', { status: 403 })), true],
    ['a server error', () => Promise.resolve(new Response('{"code":"internal","message":"x"}', { status: 500 })), false],
    ['a gateway timeout', () => Promise.resolve(new Response('<html></html>', { status: 504 })), false],
    ['a request timeout', () => Promise.resolve(new Response('', { status: 408 })), false],
    ['a lost connection', () => Promise.reject(new TypeError('Failed to fetch')), false],
    ['an abort', () => Promise.reject(new DOMException('aborted', 'AbortError')), false],
  ])('says whether %s was an answer', async (_name, fetched, answered) => {
    vi.stubGlobal('fetch', vi.fn(fetched))
    const seen: boolean[] = []
    setWriteObserver({ sent: () => undefined, settled: (_id, was) => seen.push(was) })
    await createPenfiiClient().updateSprint('s1', { expectedVersion: 1, goal: 'G' }).catch(() => undefined)
    expect(seen).toEqual([answered])
  })
})
