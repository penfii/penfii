import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedReference } from '@penfii/contracts'
import { useResolverVersion, useRichTextEnv } from '../../markdown/env'
import { useUserSocket } from '../attention/useUserSocket'
import { RichTextEnvProvider } from './RichTextEnvProvider'

const resolveReferences = vi.fn<(workspaceId: string, items: Array<{ kind: string; id: string }>) => Promise<ResolvedReference[]>>()

vi.mock('../../api', () => ({
  api: {
    resolveReferences: (workspaceId: string, items: Array<{ kind: string; id: string }>) => resolveReferences(workspaceId, items),
    me: () => Promise.resolve({ id: 'reader' }),
  },
}))
vi.mock('../identity/useSession', () => ({ useSession: () => ({ data: { id: 'reader' } }) }))

class FakeSocket {
  static last: FakeSocket | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.last = this
  }
  close() {}
  say(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

/** A reference chip as the renderer shows it: the title when the reader may read the page, else a neutral word. */
function DocTitle() {
  const env = useRichTextEnv()
  useResolverVersion(env)
  const answer = env?.resolver.want('DOC', 'page-1')
  return <span data-testid="title">{answer ? (answer.available ? answer.title : 'restricted') : 'loading'}</span>
}

function Socket() {
  useUserSocket()
  return null
}

beforeEach(() => {
  FakeSocket.last = null
  vi.stubGlobal('WebSocket', FakeSocket)
  resolveReferences.mockReset()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('reference titles and the user socket', () => {
  it('asks for the titles on screen again when the socket says what the person may see changed', async () => {
    // A Doc participant or visibility change reaches the person only as `space.changed` (#13).
    resolveReferences.mockResolvedValueOnce([{ kind: 'DOC', id: 'page-1', available: true, title: 'Roadmap' }])
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <RichTextEnvProvider workspaceId="ws-1" space={undefined}>
            <Socket />
            <DocTitle />
          </RichTextEnvProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('title').textContent).toBe('Roadmap'))
    expect(resolveReferences).toHaveBeenCalledTimes(1)

    resolveReferences.mockResolvedValueOnce([{ kind: 'DOC', id: 'page-1', available: false }])
    await waitFor(() => expect(FakeSocket.last).not.toBeNull())
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'space.changed' })
    await waitFor(() => expect(screen.getByTestId('title').textContent).toBe('restricted'))
    expect(resolveReferences).toHaveBeenCalledTimes(2)
    expect(resolveReferences).toHaveBeenLastCalledWith('ws-1', [{ kind: 'DOC', id: 'page-1' }])
  })

  it('keeps the titles it has when the socket only says the Inbox changed', async () => {
    resolveReferences.mockResolvedValueOnce([{ kind: 'DOC', id: 'page-1', available: true, title: 'Roadmap' }])
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <RichTextEnvProvider workspaceId="ws-1" space={undefined}>
            <Socket />
            <DocTitle />
          </RichTextEnvProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('title').textContent).toBe('Roadmap'))
    await waitFor(() => expect(FakeSocket.last).not.toBeNull())
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'inbox.changed' })
    // A visible change published afterwards arrives first: the inbox frame made no request in between.
    resolveReferences.mockResolvedValueOnce([{ kind: 'DOC', id: 'page-1', available: true, title: 'Roadmap v2' }])
    ;(FakeSocket.last as FakeSocket).say({ v: 1, type: 'space.changed' })
    await waitFor(() => expect(screen.getByTestId('title').textContent).toBe('Roadmap v2'))
    expect(resolveReferences).toHaveBeenCalledTimes(2)
  })
})
