// @vitest-environment jsdom
import { focusManager, QueryObserver, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ me: vi.fn(), login: vi.fn(), authOptions: vi.fn(), serverInfo: vi.fn(), getDocTree: vi.fn(), getProjectBoard: vi.fn(), getSpace: vi.fn() }))
vi.mock('../api', () => ({ api }))
const observer = vi.hoisted(() => ({ current: null as null | { sent(id: string): void; settled(id: string): void } }))
vi.mock('@penfii/api-client', async (load) => ({
  ...(await load<typeof import('@penfii/api-client')>()),
  setWriteObserver: (next: typeof observer.current) => { observer.current = next },
}))

import { queries } from './queries'
import { queryKeys } from './queryKeys'
import { useSignInGate } from '../modules/identity/useSignInGate'
import { LoginForm } from '../modules/identity/LoginForm'
import { watchOwnWrites } from './ownWrites'
import { renderWithProviders } from '../test/renderWithProviders'
import { COVERED_STALE_MS, DEFAULT_STALE_MS, setNoticesAliveUntil, setNoticesUp } from './freshness'
import { createQueryClient } from './queryClient'
import { adoptUser, noteSessionRefused } from '../app/userBoundary'

const unauthorized = () => new ApiError(401, 'unauthenticated', 'unauthenticated')
const ME = { id: 'u1', accessVersion: 'v1' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
  localStorage.clear()
  localStorage.setItem('penfii.locale', 'en-US')
  adoptUser('u1')
  // The user socket is up unless a test says otherwise.
  setNoticesUp(true)
  api.authOptions.mockResolvedValue({ providers: [], longSession: { enabled: false, maxAgeSeconds: 0, idleSeconds: 0 } })
  api.serverInfo.mockResolvedValue({ features: [] })
})
afterEach(() => {
  cleanup()
  setNoticesAliveUntil(null)
  vi.useRealTimers()
  vi.clearAllMocks()
})

const later = (ms: number) => vi.setSystemTime(Date.now() + ms)

/** Mounts a reader of `options`, waits until it has its answer, and takes it down again. */
async function visit(client: QueryClient, options: { queryKey: readonly unknown[] }) {
  const reader = new QueryObserver(client, options as never)
  const stop = reader.subscribe(() => undefined)
  await vi.waitFor(() => expect(reader.getCurrentResult().isFetching).toBe(false))
  stop()
  return reader.getCurrentResult().data
}

describe('the production freshness policy (PFI-201)', () => {
  it('reads the Workspace Docs tree on every mount, so a page made meanwhile is listed', async () => {
    const client = createQueryClient()
    api.getDocTree.mockResolvedValueOnce(['old']).mockResolvedValueOnce(['old', 'new'])
    expect(await visit(client, queries.docTree('w1'))).toEqual(['old'])
    expect(await visit(client, queries.docTree('w1'))).toEqual(['old', 'new'])
  })

  describe('the Workspace Docs tree beside a list that is on screen', () => {
    /** One reader that stays, with its answer. */
    const beside = async (enabled = true) => {
      const client = createQueryClient()
      api.getDocTree.mockResolvedValue(['page'])
      await visit(client, queries.docTree('w1'))
      expect(api.getDocTree).toHaveBeenCalledTimes(1)
      const reader = new QueryObserver(client, { ...queries.docTree('w1'), enabled })
      const stop = reader.subscribe(() => undefined)
      await vi.waitFor(() => expect(client.isFetching()).toBe(0))
      api.getDocTree.mockClear()
      return { client, stop }
    }

    it('is not read by the parts of one Doc screen that mount after it', async () => {
      const { client, stop } = await beside()
      expect(await visit(client, queries.docTree('w1'))).toEqual(['page'])
      expect(await visit(client, queries.docTree('w1'))).toEqual(['page'])
      expect(api.getDocTree).not.toHaveBeenCalled()
      stop()
    })

    it.each([
      ['it is marked out of date', (client: QueryClient) => client.invalidateQueries({ queryKey: queryKeys.docTree('w1'), refetchType: 'none' })],
      // A notice may have been missed: the list beside it knows no better.
      ['the line to the server is cut', () => setNoticesUp(false)],
      ['the page slept, and its line has been silent for too long', () => setNoticesAliveUntil(Date.now() - 1)],
    ] as const)('is read when %s', async (_name, make) => {
      const { client, stop } = await beside()
      await make(client)
      await visit(client, queries.docTree('w1'))
      expect(api.getDocTree).toHaveBeenCalledTimes(1)
      stop()
    })

    it('is read when the other one only waits to be used', async () => {
      const { client, stop } = await beside(false)
      await visit(client, queries.docTree('w1'))
      expect(api.getDocTree).toHaveBeenCalledTimes(1)
      stop()
    })
  })

  it('keeps an answer for the time named: a second screen reads nothing until then', async () => {
    const client = createQueryClient()
    api.getSpace.mockResolvedValue({})
    api.getProjectBoard.mockResolvedValue({})
    const both = async () => { await visit(client, queries.space('w1')); await visit(client, queries.projectBoard('p1')) }
    await both()
    // (A second short of it: waiting for an answer moves the faked clock a few steps.)
    later(DEFAULT_STALE_MS - 1000)
    await both()
    expect([api.getSpace.mock.calls.length, api.getProjectBoard.mock.calls.length]).toEqual([1, 1])
    later(1001)
    await both()
    expect([api.getSpace.mock.calls.length, api.getProjectBoard.mock.calls.length]).toEqual([2, 1])
    later(COVERED_STALE_MS)
    await both()
    expect(api.getProjectBoard).toHaveBeenCalledTimes(2)
  })

  it('reads again, on the next screen, what a write of this tab may have changed', async () => {
    const client = createQueryClient()
    const stop = watchOwnWrites(client)
    api.getSpace.mockResolvedValue({})
    await visit(client, queries.space('w1'))
    client.setQueryData(queryKeys.me, ME as never)
    const shown = new QueryObserver(client, { queryKey: ['shown'], queryFn: async () => 1 })
    const unsubscribe = shown.subscribe(() => undefined)
    await vi.waitFor(() => expect(shown.getCurrentResult().isSuccess).toBe(true))
    observer.current?.sent('write-1')
    observer.current?.settled('write-1')
    expect(client.getQueryState(queryKeys.space('w1'))?.isInvalidated).toBe(true)
    expect(client.getQueryState(queryKeys.me)?.isInvalidated).toBe(false)
    expect(client.getQueryState(['shown'])?.isInvalidated).toBe(false)
    expect(api.getSpace).toHaveBeenCalledTimes(1)
    await visit(client, queries.space('w1'))
    expect(api.getSpace).toHaveBeenCalledTimes(2)
    unsubscribe()
    stop()
  })
})

describe('while the user socket is down, nothing is taken as current', () => {
  const reads = () => [api.getSpace, api.getProjectBoard, api.getDocTree, api.me].map((read) => read.mock.calls.length)
  // The Space has its own `refetchOnMount`, the Board and the Docs tree of a Project the long time.
  const all = () => [queries.space('w1'), queries.projectBoard('p1'), queries.docTree('w1', 'p1'), queries.me()]
  beforeEach(() => {
    for (const read of [api.getSpace, api.getProjectBoard, api.getDocTree, api.me]) read.mockResolvedValue({})
  })

  it('reads on the next mount, and keeps answers again once it is up', async () => {
    const client = createQueryClient()
    for (const options of all()) await visit(client, options)
    setNoticesUp(false)
    for (const options of all()) await visit(client, options)
    expect(reads()).toEqual([2, 2, 2, 2])
    setNoticesUp(true)
    for (const options of all()) await visit(client, options)
    expect(reads()).toEqual([2, 2, 2, 2])
  })

  it('reads nothing because it went down, and what is on screen when the tab comes back', async () => {
    const client = createQueryClient()
    client.mount()
    const readers = all().map((options) => new QueryObserver(client, options as never))
    const stops = readers.map((reader) => reader.subscribe(() => undefined))
    await vi.waitFor(() => expect(client.isFetching()).toBe(0))
    setNoticesUp(false)
    expect(reads()).toEqual([1, 1, 1, 1])
    focusManager.setFocused(false)
    focusManager.setFocused(true)
    await vi.waitFor(() => expect(reads()).toEqual([2, 2, 2, 2]))
    focusManager.setFocused(undefined)
    for (const stop of stops) stop()
    client.unmount()
  })
})

function Gate() {
  const gate = useSignInGate()
  return <p>phase: {gate.phase}</p>
}

async function refusedProfile(client: QueryClient) {
  api.me.mockRejectedValueOnce(unauthorized())
  await client.fetchQuery(queries.me()).catch(() => undefined)
  api.me.mockClear()
}

describe('the sign-in page after the server has just refused', () => {
  const open = (client: QueryClient) => renderWithProviders(<Gate />, { route: '/login', client })

  it('shows the form at once from a fresh cached 401, without asking', async () => {
    const client = createQueryClient()
    await refusedProfile(client)
    later(1000)
    open(client)
    expect(screen.getByText('phase: form')).toBeTruthy()
    expect(api.me).not.toHaveBeenCalled()
  })

  it('takes the refusal of another request too, whose cache is gone with the session', () => {
    noteSessionRefused()
    open(createQueryClient())
    expect(screen.getByText('phase: form')).toBeTruthy()
    expect(api.me).not.toHaveBeenCalled()
  })

  it('asks when the refusal is old', async () => {
    const client = createQueryClient()
    await refusedProfile(client)
    later(6000)
    api.me.mockResolvedValue(ME)
    open(client)
    expect(screen.getByText('phase: checking')).toBeTruthy()
    await waitFor(() => expect(screen.getByText('phase: redirecting')).toBeTruthy())
    expect(api.me).toHaveBeenCalledTimes(1)
  })

  it('reads the profile once when the person then signs in on the form', async () => {
    noteSessionRefused()
    const client = createQueryClient()
    api.login.mockResolvedValue(undefined)
    api.me.mockResolvedValue(ME)
    renderWithProviders(<LoginForm />, { route: '/login', client })
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'dana@example.com' } })
    fireEvent.change(document.querySelector('input[type=password]')!, { target: { value: 'pw' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log in' })) })
    await waitFor(() => expect(client.getQueryData(queryKeys.me)).toBeTruthy())
    expect(api.me).toHaveBeenCalledTimes(1)
  })
})
