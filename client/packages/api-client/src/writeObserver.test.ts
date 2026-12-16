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
})
