import { onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Space } from '@penfii/contracts'
import { ApiError } from '@penfii/api-client'
import { boardsFollowSpace, spaceChanged, SPREAD_MS, versionCatchUp } from './versionCatchUp'
import { versionReads } from './useUserSocket'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  onlineManager.setOnline(true)
})

const settle = () => vi.advanceTimersByTimeAsync(0)

describe('one timer and one run at a time', () => {
  function machine() {
    let finish: () => void = () => undefined
    const run = vi.fn((_version: string) => new Promise<void>((resolve) => { finish = resolve }))
    const retry = vi.fn()
    const versions = versionCatchUp(run, retry, () => undefined, () => 1)
    versions.ready('1')
    return { versions, run, retry, finish: async () => { finish(); await settle() } }
  }

  it('starts after the spread and is not pushed back by versions that keep moving', async () => {
    const { versions, run } = machine()
    versions.heartbeat('2')
    await vi.advanceTimersByTimeAsync(SPREAD_MS - 1)
    versions.heartbeat('3')
    expect(run).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(run.mock.calls).toEqual([['3']])
  })

  it('does not start a second run over a slow one, and runs once more after it for a newer version', async () => {
    const { versions, run, finish } = machine()
    versions.heartbeat('2')
    await vi.advanceTimersByTimeAsync(SPREAD_MS)
    for (const version of ['3', '4']) {
      await vi.advanceTimersByTimeAsync(15_000)
      versions.heartbeat(version)
    }
    expect(run).toHaveBeenCalledTimes(1)
    await finish()
    await vi.advanceTimersByTimeAsync(SPREAD_MS)
    expect(run.mock.calls).toEqual([['2'], ['4']])
  })

  it('takes no snapshot at a heartbeat without a version, also before there ever was one', () => {
    const current = vi.fn()
    const versions = versionCatchUp(async () => undefined, () => undefined, current)
    versions.ready(null)
    versions.heartbeat(null)
    versions.heartbeat(undefined)
    expect(current).not.toHaveBeenCalled()
  })

  it('reads nothing for the same version or none, and drops the timer at user.ready', async () => {
    const { versions, run } = machine()
    versions.heartbeat('1')
    versions.heartbeat(undefined)
    versions.heartbeat('2')
    versions.ready('2')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).not.toHaveBeenCalled()
  })
})

// PFI-240: every order of the events up to four long, over one list on screen. The list's answer is the version the server
// had when the request was sent.
const EVENTS = ['moved', 'same', 'none', 'start', 'answer', 'fail', 'offline', 'ready'] as const
type Event = (typeof EVENTS)[number]

async function play(events: readonly Event[]) {
  onlineManager.setOnline(true)
  const client = new QueryClient()
  client.mount()
  let server = 1
  let waiting: Array<{ answer: () => void; fail: () => void }> = []
  const read = vi.fn(() => {
    const seen = server
    return new Promise<number>((resolve, reject) => waiting.push({ answer: () => resolve(seen), fail: () => reject(new ApiError(500, 'x', 'x')) }))
  })
  client.setQueryData(['favorites', 'w'], 1)
  const stop = new QueryObserver(client, { queryKey: ['favorites', 'w'], queryFn: read, staleTime: Infinity, retry: false }).subscribe(() => undefined)
  const reads = versionReads(client, boardsFollowSpace(client), () => undefined)
  const versions = versionCatchUp(reads.run, reads.retry, () => undefined, () => 1)
  versions.ready('1')
  const settleReads = async (ok: boolean) => {
    const now = waiting
    waiting = []
    for (const request of now) (ok ? request.answer : request.fail)()
    await settle()
  }
  for (const event of events) {
    if (event === 'moved') versions.heartbeat(String((server += 1)))
    if (event === 'same') versions.heartbeat(String(server))
    if (event === 'none') versions.heartbeat(undefined)
    if (event === 'start') await vi.advanceTimersByTimeAsync(SPREAD_MS)
    if (event === 'answer') await settleReads(true)
    if (event === 'fail') await settleReads(false)
    if (event === 'offline') onlineManager.setOnline(false)
    if (event === 'ready') {
      // A new socket: its own catch-up reads what a moved version may have changed.
      versions.ready(String(server))
      reads.reset()
      if (server > 1) reads.follow(Date.now(), client.invalidateQueries())
    }
    await settle()
  }
  // The connection is well again: heartbeats come, every request is answered.
  onlineManager.setOnline(true)
  for (let beat = 0; beat < 4; beat += 1) {
    versions.heartbeat(String(server))
    await vi.advanceTimersByTimeAsync(SPREAD_MS)
    await settleReads(true)
  }
  const result = { shown: client.getQueryData(['favorites', 'w']), server, requests: read.mock.calls.length }
  versions.stop()
  stop()
  client.unmount()
  client.clear()
  return result
}

const sequences = (length: number): Event[][] => (length === 0 ? [[]] : sequences(length - 1).flatMap((head) => EVENTS.map((event) => [...head, event])))

describe('every order of heartbeats, answers, failures, going offline and user.ready', () => {
  it.each(EVENTS)('starting with "%s": the list ends up current, and nothing is asked when nothing changed', async (first) => {
    const wrong: string[] = []
    for (const rest of sequences(3)) {
      const events = [first, ...rest]
      const { shown, server, requests } = await play(events)
      if (shown !== server) wrong.push(`${events.join(' ')}: shows ${String(shown)}, server has ${server}`)
      if (!events.includes('moved') && requests !== 0) wrong.push(`${events.join(' ')}: ${requests} requests with nothing changed`)
    }
    expect(wrong.slice(0, 5)).toEqual([])
  })
})

describe('what of a Space makes the Boards be read again', () => {
  const project = (id: string, over: object = {}) => ({ id, participating: true, canManage: false, canEdit: true, ...over })
  const space = (projects: object[], channels: string[] = ['c1']) => ({ projects, channels: channels.map((id) => ({ id })) }) as Space

  it('the person’s part in a Project, a Project gained or lost, and the channels; not a name or an order', () => {
    const before = space([project('a'), project('b')])
    expect(spaceChanged(before, space([project('b'), project('a', { name: 'renamed' })]))).toBe(false)
    for (const after of [
      space([project('a', { canEdit: false }), project('b')]),
      space([project('a'), project('b', { participating: false })]),
      space([project('a')]),
      space([project('a'), project('b'), project('c')]),
      space([project('a'), project('b')], []),
    ]) expect(spaceChanged(before, after)).toBe(true)
  })
})
