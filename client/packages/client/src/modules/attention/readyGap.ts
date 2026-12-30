import type { Query, QueryClient } from '@tanstack/react-query'
import type { Space } from '@penfii/contracts'
import { queryKeys } from '../../data/queryKeys'
import { readEarlier } from '../../data/accessCatchUp'
import { applyCounts } from './spaceCounts'

/**
 * The first `user.ready` of a page (PFI-344, contract K3). The server sends notices from the moment it subscribes, which is
 * before `ready`: what changed between a read of the screen and that subscription is told by nobody. So what was asked before
 * `ready` arrived is asked once more: the Inbox and its count, the work lists and the Doc trees on screen, and the unread
 * counts of the listed conversations (by the counts route, not by reading the whole Space).
 */

const LISTS: ReadonlySet<unknown> = new Set([
  queryKeys.all.inbox[0], queryKeys.all.inboxUnread[0], queryKeys.all.scopeDataset[0], 'home-work', 'doc-tree',
])

/** After the read on the wire, if there is one: it may have left before the change, and cutting it off would fail it. */
function afterItsRead(query: Query, then: () => void): void {
  if (query.state.fetchStatus === 'fetching') void query.fetch().then(then, then)
  else then()
}

/**
 * Picks, when `ready` arrives, what was asked before it and is not already read again (`covered`), and returns what reads it.
 * The picking is done at once, so that no read sent in answer to `ready` is taken for an earlier one.
 */
export function readyGap(queryClient: QueryClient, readyAt: number, covered: (query: Query) => boolean): () => void {
  const earlier = (query: Query) => readEarlier(query, readyAt + 1) && !covered(query)
  const lists = queryClient.getQueryCache().findAll({ predicate: (query) => LISTS.has(query.queryKey[0]) && earlier(query) })
  const spaces = queryClient.getQueryCache().findAll({ queryKey: queryKeys.all.space, predicate: earlier })
  return () => {
    // Nobody is looking: marked, and coming back to the tab reads what it shows.
    const hidden = document.visibilityState === 'hidden'
    for (const query of lists) {
      afterItsRead(query, () => void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, ...(hidden ? { refetchType: 'none' as const } : {}) }))
    }
    // A hidden tab's Space counts its conversations when the person returns (`countOnReturn`).
    if (hidden) return
    for (const query of spaces) {
      afterItsRead(query, () => {
        const space = query.state.data as Space | undefined
        if (!space || query.getObserversCount() === 0) return
        const ids = [...space.channels, ...space.dms].map((item) => item.conversationId)
        if (ids.length > 0) applyCounts(queryClient, String(query.queryKey[1]), ids)
      })
    }
  }
}
