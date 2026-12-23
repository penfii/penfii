import type { Query, QueryClient } from '@tanstack/react-query'
import type { LaterItem, ProjectPins, RecentVisitPage } from '@penfii/contracts'
import { invalidateNoted } from '../modules/work/ownWrites'
import { queryKeys } from '../queryKeys'

/** A Ticket or a Doc as a list names it: Saved, Later and the recent visits put a Ticket's key before its title. */
type Named = { kind: 'TICKET' | 'DOC'; id: string; title: string; listed: string }

type Ref = { kind: string; targetId: string; title: string | null }

const differs = (named: Named, entry: Ref) => entry.kind === named.kind && entry.targetId === named.id && entry.title !== null && entry.title !== named.listed

/** By the first part of the query key: whether what the list holds names the object by another title. */
const OUTDATED: Record<string, (data: unknown, named: Named) => boolean> = {
  [queryKeys.all.favorites[0]]: (data, named) => (data as Ref[]).some((entry) => differs(named, entry)),
  [queryKeys.all.later[0]]: (data, named) => (data as LaterItem[]).some((entry) => differs(named, entry)),
  'recent-visits': (data, named) => (data as RecentVisitPage).items.some((entry) => differs(named, entry)),
  [queryKeys.all.projectPinsAll[0]]: (data, named) => (data as ProjectPins).pins.some((pin) => {
    const target = named.kind === 'TICKET' ? pin.ticket : pin.doc
    return target?.id === named.id && target.title !== named.title
  }),
}

function namedBy(query: Query): Named | null {
  const [root, id] = query.queryKey
  const data = query.state.data as { key?: string; title?: unknown } | undefined
  if (typeof id !== 'string' || typeof data?.title !== 'string') return null
  if (root === queryKeys.all.ticket[0]) return { kind: 'TICKET', id, title: data.title, listed: `${data.key ?? ''} ${data.title}` }
  if (root === queryKeys.doc(id)[0]) return { kind: 'DOC', id, title: data.title, listed: data.title }
  return null
}

/**
 * Saved, Later, the recent visits and the Project pins show the titles of other objects, and no notice tells them of a new
 * one. A Ticket or Doc that arrives (the answer of a save, or a read this tab makes for its feed or its screen) is compared
 * with them: a list that names it by another title is read again, the others are left alone. A list that the writer of
 * the change is reading again already is left alone too.
 */
export function watchNamedTitles(queryClient: QueryClient): void {
  const cache = queryClient.getQueryCache()
  cache.subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return
    const named = namedBy(event.query)
    if (!named) return
    // After the code that put the answer there has started its own reads.
    queueMicrotask(() => {
      for (const list of cache.getAll()) {
        const outdated = OUTDATED[String(list.queryKey[0])]
        if (!outdated || list.state.isInvalidated || list.state.data === undefined || !outdated(list.state.data, named)) continue
        void invalidateNoted(queryClient, list.queryKey, { only: (query) => query === list })
      }
    })
  })
}
