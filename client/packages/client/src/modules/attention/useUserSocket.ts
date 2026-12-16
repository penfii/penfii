import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { queryKeys } from '../../queryKeys'
import { announceAccessChanged } from './accessChanged'
import { openLiveSocket } from '../../realtime/liveSocket'

/**
 * One socket for the signed-in person. It only says "your Inbox changed", "your channels changed" or "your unread counts changed"; the page then asks the
 * API, so nothing private travels on the socket. A missed notice heals on focus or the next poll. Connecting, waiting
 * between attempts and stopping are `openLiveSocket`'s.
 */
/**
 * Root keys of the lists that depend on what this person may read: the Docs (tree, home, recent, activity), My Work and the
 * Home work list, favourites and saved-for-later, search and the palette, and saved views. A role or Team change ends the
 * socket; when it opens again these are read again (only those on screen are fetched; the rest are marked old).
 */
const ACCESS_LISTS: ReadonlySet<string> = new Set([
  'doc-tree', 'doc-home', 'doc-recent', 'doc-activity',
  'scope-dataset', 'home-work', 'favorites', 'later', 'search', 'palette', 'project-views', 'wide-views',
])

export function useUserSocket() {
  const queryClient = useQueryClient()
  useEffect(() => {
    const live = openLiveSocket({
      path: () => '/v1/ws/user',
      probe: () => api.me(),
      onFrame: (data) => {
        try {
          const frame = JSON.parse(data) as { type?: string }
          if (frame.type === 'inbox.changed') {
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inbox })
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inboxUnread })
          }
          if (frame.type === 'user.ready') {
            // Reads can finish before this first socket is ready. A membership change in that gap has no open socket to
            // deliver its notice, so treat every ready as a catch-up (including the first one) and re-check current access.
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inbox })
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inboxUnread })
            // A role given or taken ends this socket: an open Ticket (one this person may no longer read answers "not found")
            // is read again, also when no Board socket of its Project is open.
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.ticket })
            // The same for the lists a Project role or a Team gives or takes (an open Doc page or Board has its own socket).
            void queryClient.invalidateQueries({ predicate: (query) => ACCESS_LISTS.has(String(query.queryKey[0])) })
            announceAccessChanged()
          }
          if (frame.type === 'unread.changed') {
            // A message came to a conversation this person counts unread messages of: the side list and the tab title count
            // again. The screens do not re-check access for this (that is what `space.changed` is for).
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
          }
          if (frame.type === 'space.changed') {
            // Put into a private channel or left one: every Workspace's channel list is read again.
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
            announceAccessChanged()
          }
        } catch {
          // A malformed frame is ignored; the next poll catches up.
        }
      },
    })
    return () => live.close()
  }, [queryClient])
}
