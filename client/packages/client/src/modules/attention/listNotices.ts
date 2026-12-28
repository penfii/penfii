import type { Query, QueryClient, QueryKey } from '@tanstack/react-query'

/** A part of the lists under a key: `name` tells the reads of one part from those of another. */
export type ListPart = { name: string; predicate: (query: Query) => boolean }

/**
 * Reads lists again for a notice of the user socket (`work.changed`, `docs.changed`, PFI-276) without cutting off a read
 * that is on its way: a list has at most one read in flight and one waiting. The waiting one is needed because the read on
 * the wire may have been answered before the change.
 */
export function listReads(client: QueryClient, markOnly: (queryKey: QueryKey, part?: ListPart) => void) {
  // Present: a read of these lists is on its way. True: they are read once more when it ends.
  const running = new Map<string, boolean>()
  let stopped = false
  function read(queryKey: QueryKey, part?: ListPart): void {
    if (stopped) return
    // Nobody is looking: coming back to the tab reads what it shows.
    if (document.visibilityState === 'hidden') return markOnly(queryKey, part)
    const id = JSON.stringify([queryKey, part?.name])
    const filters = { queryKey, predicate: part?.predicate }
    if (running.has(id)) {
      running.set(id, true)
      return
    }
    running.set(id, client.isFetching(filters) > 0)
    void client.invalidateQueries(filters, { cancelRefetch: false }).finally(() => {
      const again = running.get(id)
      running.delete(id)
      if (again) read(queryKey, part)
    })
  }
  return { read, stop: () => { stopped = true } }
}
