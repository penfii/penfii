import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { queryKeys } from '../../queryKeys'
import type { Me } from '@penfii/contracts'
import { announceAccessChanged } from './accessChanged'
import { SPACE_WAIT_MS, catchUpFor, docsOfLostProject, docsOfOneProject, readEarlier, settledOrAfter, trackFetchStarts, type Known } from './accessCatchUp'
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
  // The recent visits (and the count the setting shows) leave out what is no longer open to the person and take it back (PFI-149).
  'recent-visits', 'recent-visit-settings',
])
/** What a Project or channel archived, put into the trash or restored changes at once: the lists that show places, and the Workspace's own archive and trash of them. */
const PLACE_LISTS: ReadonlySet<string> = new Set(['recent-visits', 'recent-visit-settings', 'space-trash', 'space-archive'])

/** Everything a `user.ready` can read again because access may have changed. */
const ACCESS_DEPENDENT: ReadonlySet<string> = new Set([...ACCESS_LISTS, queryKeys.all.space[0], queryKeys.all.inbox[0], queryKeys.all.inboxUnread[0], queryKeys.all.ticket[0]])

export function useUserSocket() {
  const queryClient = useQueryClient()
  // Before any read of this screen starts (they start in effects, after this render): when each read began is what tells an
  // answer that came before the version from one that did not. The app's own client does this from its creation.
  trackFetchStarts(queryClient.getQueryCache())
  useEffect(() => {
    // The version of what this person may read, as `GET /v1/me` told it when the shell opened: every read that the screens
    // make starts after that answer, so a `user.ready` with the same version means none of them can be out of date.
    const me = queryClient.getQueryData<Me>(queryKeys.me)
    let known: Known = { version: me?.accessVersion ?? null, at: queryClient.getQueryState(queryKeys.me)?.dataUpdatedAt ?? 0 }
    let first = true
    const live = openLiveSocket({
      path: () => '/v1/ws/user',
      probe: () => api.me(),
      onFrame: (data) => {
        try {
          const frame = JSON.parse(data) as { type?: string; accessVersion?: unknown }
          if (frame.type === 'inbox.changed') {
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inbox })
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inboxUnread })
          }
          if (frame.type === 'user.ready') {
            // Reads can finish before this socket is ready, and a change in that gap has no open socket to deliver its
            // notice (the same after a reconnect). The server says whether access changed: the version it sends now is
            // compared with the last one seen, so an unchanged version needs no read of what depends on access.
            const catchUp = catchUpFor(known, frame.accessVersion, first)
            const startedAt = Date.now()
            const seenAt = known.at
            known = { version: typeof frame.accessVersion === 'string' ? frame.accessVersion : null, at: Date.now() }
            first = false
            if (catchUp !== 'notices') {
              // A first read of the Space still on the wire that was sent before the change (or before the version was seen) can
              // be answered as before it: a person let out of the Workspace while the page opened is shown it as a member. Asked
              // again below it would only be waited for, as a read is started anew only for a query that already has an answer;
              // so it is dropped first (its caller gets the new answer) and the Space is read afresh.
              void queryClient.cancelQueries(
                {
                  queryKey: queryKeys.all.space,
                  predicate: (query) => query.state.data === undefined && query.state.fetchStatus === 'fetching'
                    && (catchUp === 'everything' || readEarlier(query, seenAt)),
                },
                { revert: false, silent: true },
              )
            }
            if (catchUp === 'earlier-reads') {
              // Only an answer that was read before the version was seen can be out of date; a read in flight is left alone.
              void queryClient.invalidateQueries({ predicate: (query) => ACCESS_DEPENDENT.has(String(query.queryKey[0])) && readEarlier(query, seenAt) })
            }
            let spaceRead: Promise<unknown> = Promise.resolve()
            if (catchUp !== 'earlier-reads') {
              // A reconnect may have missed a notice that is not about access: an Inbox item, an unread count.
              spaceRead = queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
              void queryClient.invalidateQueries({ queryKey: queryKeys.all.inbox })
              void queryClient.invalidateQueries({ queryKey: queryKeys.all.inboxUnread })
            }
            if (catchUp === 'everything') {
              // A role given or taken ends this socket: an open Ticket (one this person may no longer read answers "not found")
              // is read again, also when no Board socket of its Project is open.
              void queryClient.invalidateQueries({ queryKey: queryKeys.all.ticket })
              // The same for the lists a Project role or a Team gives or takes (an open Doc page or Board has its own socket).
              void queryClient.invalidateQueries({ predicate: (query) => ACCESS_LISTS.has(String(query.queryKey[0])) && !docsOfOneProject(query) })
              // The side list of a Project reads that Project's Docs. A person let out of the Project is told by the Space, and its
              // Docs would answer "not found" in the same moment: they are read again once the Space has answered, and not at all
              // for a Project it no longer lists (the answer is only marked old, for the day the person is let in again).
              // Only a Space answered for this catch-up counts: when that read failed or does not come, the Docs are read as they were.
              void settledOrAfter(spaceRead, SPACE_WAIT_MS).then(() => {
                void queryClient.invalidateQueries({ predicate: (query) => docsOfOneProject(query) && !docsOfLostProject(queryClient, query, startedAt) })
                void queryClient.invalidateQueries({ predicate: (query) => docsOfLostProject(queryClient, query, startedAt), refetchType: 'none' })
              })
              announceAccessChanged()
            }
          }
          if (frame.type === 'unread.changed') {
            // A message came to a conversation this person counts unread messages of: the side list and the tab title count
            // again. The screens do not re-check access for this (that is what `space.changed` is for).
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
          }
          if (frame.type === 'space.changed') {
            // Put into a private channel or left one, or a place archived, trashed or restored: every Workspace's channel list
            // is read again, and so are the recent visits (a trashed place leaves them, a restored one comes back).
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
            void queryClient.invalidateQueries({ predicate: (query) => PLACE_LISTS.has(String(query.queryKey[0])) })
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
