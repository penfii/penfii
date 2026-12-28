import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, test, vi } from 'vitest'
import { hasFreshQueryResult, retryCancelledRead } from './queryRead'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe('retryCancelledRead', () => {
  test('restarts a shared read cancelled by query invalidation', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const first = deferred<string>()
    let calls = 0
    const options = {
      queryKey: ['shared-read', 'cancelled'],
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        calls += 1
        if (calls === 1) {
          signal.addEventListener('abort', () => first.resolve('aborted result'), { once: true })
          return first.promise
        }
        return Promise.resolve('replacement result')
      },
    }

    const original = client.fetchQuery(options)
    void original.catch(() => undefined)
    const waiting = retryCancelledRead(() => client.fetchQuery(options))
    await client.cancelQueries({ queryKey: options.queryKey })

    await expect(waiting).resolves.toBe('replacement result')
    expect(calls).toBe(2)
    client.clear()
  })

  test('does not retry a real read error', async () => {
    const failure = new Error('offline')
    const read = vi.fn().mockRejectedValue(failure)

    await expect(retryCancelledRead(read)).rejects.toBe(failure)
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('does not treat cached data restored after refetch cancellation as fresh', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const key = ['shared-read', 'freshness']
    const held = deferred<string>()
    let startedSecond!: () => void
    const secondStarted = new Promise<void>((resolve) => { startedSecond = resolve })
    let calls = 0
    const queryFn = ({ signal }: { signal: AbortSignal }) => {
      calls += 1
      if (calls === 1) return Promise.resolve('cached result')
      startedSecond()
      signal.addEventListener('abort', () => held.resolve('cancelled result'), { once: true })
      return held.promise
    }
    await client.fetchQuery({ queryKey: key, queryFn })
    const before = client.getQueryState(key)?.dataUpdatedAt ?? 0
    const observer = new QueryObserver(client, { queryKey: key, queryFn, staleTime: Infinity, retry: false })
    const refetch = observer.refetch({ cancelRefetch: false })
    await secondStarted
    await client.cancelQueries({ queryKey: key })
    const result = await refetch

    expect(result.data).toBe('cached result')
    expect(hasFreshQueryResult(result, before)).toBe(false)
    client.clear()
  })
})
