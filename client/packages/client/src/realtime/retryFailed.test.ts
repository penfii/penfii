import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { retryFailedReads } from './retryFailed'

// UI-2 O-14: a list read again while the database was down kept its old rows under "database unavailable" until
// somebody pressed Try again, because only reads with nothing to show were asked again.
describe('the reads asked again when the server may be back', () => {
  const setup = async (error: Error) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let down = false
    let calls = 0
    const observer = new QueryObserver(client, { queryKey: ['tree'], queryFn: async () => { calls += 1; if (down) throw error; return `tree ${String(calls)}` } })
    const stop = observer.subscribe(() => {})
    await observer.refetch()
    down = true
    await observer.refetch()
    down = false
    return { client, observer, stop, calls: () => calls }
  }
  const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve))

  it('include one that shows its error over what it read before', async () => {
    const { client, observer, stop, calls } = await setup(new TypeError('Failed to fetch'))
    expect(observer.getCurrentResult().isError).toBe(true)
    expect(observer.getCurrentResult().data).toBeDefined()
    const before = calls()
    retryFailedReads(client)
    await client.getQueryCache().find({ queryKey: ['tree'] })!.promise
    await settled()
    expect(observer.getCurrentResult().isError).toBe(false)
    expect(calls()).toBe(before + 1)
    // Read now: the next sign asks nothing.
    retryFailedReads(client)
    expect(calls()).toBe(before + 1)
    stop()
  })

  it('leave one that failed for its own reason', async () => {
    const { client, stop, calls } = await setup(new Error('not found'))
    const before = calls()
    retryFailedReads(client)
    expect(calls()).toBe(before)
    stop()
  })
})
