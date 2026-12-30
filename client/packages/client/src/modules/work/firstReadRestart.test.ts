// @vitest-environment jsdom
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it } from 'vitest'
import { queryKeys } from '../../data/queryKeys'
import { invalidateNoted, noteWriteSent, noteWriteSettled, ownEcho, refreshOwn } from '../../data/ownWrites'

/** A query on screen whose requests stay on the wire until the test answers them, each with its own value. */
function held(client: QueryClient, queryKey: readonly unknown[]) {
  const answers: Array<(value: string) => void> = []
  const observer = new QueryObserver(client, { queryKey, retry: false, queryFn: () => new Promise<string>((resolve) => answers.push(resolve)) })
  const stop = observer.subscribe(() => undefined)
  return { answers, stop }
}

describe('reading again while the first read of a query is still on the wire', () => {
  it('asks anew, and what the earlier request brings is not kept', async () => {
    const client = new QueryClient()
    const key = queryKeys.projectStatusSummary('p')
    const query = held(client, key)
    expect(query.answers).toHaveLength(1)
    const read = refreshOwn(client, [key])
    expect(query.answers).toHaveLength(2)
    query.answers[0]!('sent before the change')
    query.answers[1]!('sent after the change')
    await read
    expect(client.getQueryData(key)).toBe('sent after the change')
    query.stop()
  })

  // A prefetch, or a screen left while its read is on the wire: nothing reads it again, and its success would take the
  // mark "out of date" off an answer that left before the change.
  it.each([['with no answer yet', undefined], ['that holds an answer', 'older']])('leaves a read nobody watches, %s, out of date once it is answered', async (_name, held) => {
    const client = new QueryClient()
    const key = queryKeys.projectStatusSummary('p')
    if (held) client.setQueryData(key, held, { updatedAt: 1 })
    let answer: (value: string) => void = () => undefined
    const sent = client.fetchQuery({ queryKey: key, staleTime: 0, queryFn: () => new Promise<string>((resolve) => { answer = resolve }) })
    noteWriteSent(`unwatched-${String(held)}`)
    noteWriteSettled(`unwatched-${String(held)}`)
    await refreshOwn(client, [key])
    answer('sent before the change')
    await expect(sent).resolves.toBe('sent before the change')
    // The echo of the write: it must not be taken as covered by the read above.
    let ran = false
    ownEcho(`unwatched-${String(held)}`, (skip) => {
      ran = true
      void invalidateNoted(client, key, { skip })
    }, () => undefined)
    expect(ran).toBe(true)
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })
})
