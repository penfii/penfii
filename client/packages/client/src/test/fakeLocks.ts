/**
 * Web Locks as the browser keeps them, exclusive locks only: one holder a name, waiters in order, `ifAvailable`
 * answered with null. jsdom has none. `open(name)` is another tab holding a lock; the returned call closes it.
 */
export function fakeLocks() {
  const held = new Set<string>()
  const waiting = new Map<string, Array<() => void>>()
  // As in the browser, a released name goes straight to the next waiter: nothing can get in between.
  const release = (name: string) => {
    const next = waiting.get(name)?.shift()
    if (next) next()
    else held.delete(name)
  }
  async function request(name: string, ...rest: unknown[]): Promise<unknown> {
    const work = rest[rest.length - 1] as (lock: { name: string } | null) => unknown
    const options = rest.length > 1 ? rest[0] as { ifAvailable?: boolean } : {}
    // Like the browser, never in the caller's own turn.
    await Promise.resolve()
    if (held.has(name)) {
      if (options.ifAvailable) return work(null)
      await new Promise<void>((resolve) => waiting.set(name, [...(waiting.get(name) ?? []), resolve]))
    }
    held.add(name)
    try {
      return await work({ name })
    } finally {
      release(name)
    }
  }
  return {
    request,
    query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
    open(name: string): () => void {
      held.add(name)
      return () => release(name)
    },
  }
}
