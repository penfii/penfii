import { useEffect } from 'react'
import { useQueryClient, type Query, type QueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { queryKeys } from '../../queryKeys'
import type { Me } from '@penfii/contracts'
import { setNoticesUp } from '../../app/freshness'
import { announceAccessChanged } from './accessChanged'
import { SPACE_WAIT_MS, catchUpFor, ofLostProject, ofOneProject, readEarlier, settledOrAfter, trackFetchStarts, type Known } from './accessCatchUp'
import { openLiveSocket } from '../../realtime/liveSocket'
import { countOnReturn, unreadChanged } from './spaceCounts'

/**
 * One socket for the signed-in person. It only says "your Inbox changed", "your channels changed" or "your unread counts changed"; the page then asks the
 * API, so nothing private travels on the socket. A missed notice heals on focus or the next poll. Connecting, waiting
 * between attempts and stopping are `openLiveSocket`'s.
 *
 * When access may have changed (PFI-201), every answer held is first marked out of date, whatever its key, so that nothing
 * is shown from the cache as if it were current: the next screen or focus that uses it reads it again. Only the keys of
 * `ACCESS_FREE` are left as they are, so a key nobody thought of here is safe. Some are also read at once (the lists below).
 */

/** Root keys of what does not depend on who may read what. When in doubt a key does not belong here. */
export const ACCESS_FREE: ReadonlySet<string> = new Set([
  // What the server is and offers, the same for everyone, signed in or not.
  'server-info', 'auth-providers', 'push-public-key',
  // The person's own account, gated by the session alone (its end is a 401), and the source of the access version itself:
  // marking it would read it again only to learn what the frame has just said.
  'me',
])

const dependsOnAccess = (query: Query) => !ACCESS_FREE.has(String(query.queryKey[0]))

/** Other people's data, shown by the Workspace's administration, and the role that decides whether to show it at all. */
const administration = (query: Query) => { const root = String(query.queryKey[0]); return root === 'workspaces' || root.startsWith('admin-') }

/**
 * Marks as out of date, without reading, every answer that depends on access (all of them, or those `which` picks). A read
 * on the wire would take the mark off when it is answered, though it may have been answered before the change: unless it is
 * about to be asked again (`rereads`), it is marked once more after it arrives.
 */
function markOutOfDate(client: QueryClient, rereads: (query: Query) => boolean, which: (query: Query) => boolean = () => true) {
  const predicate = (query: Query) => dependsOnAccess(query) && which(query)
  const onTheWire = client.getQueryCache().findAll({ predicate, fetchStatus: 'fetching' }).filter((query) => !(query.isActive() && rereads(query)))
  void client.invalidateQueries({ predicate, refetchType: 'none' })
  for (const query of onTheWire) {
    const mark = () => client.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'none' })
    void query.fetch().then(mark, mark)
  }
}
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
  // The Board says what this person may do on it, and a role change ends its socket without reading it again (PFI-201:
  // it stays current for minutes, so focus no longer does).
  'project-board',
  // Every other answer that says what this person may do (`can*`, `myRole`), which a role or a designation changes: an open
  // screen would keep its controls until the next focus. An open Doc page has its own socket. Not the lifecycle of a Project or
  // channel: only the screen of one that cannot be opened reads it, where asking again is mostly refused; it is marked old.
  'project-pins', 'project-planning', 'project-calendar', 'project-schedule',
  'ticket-dependencies', 'ticket-comments', 'ticket-mirrors', 'ticket-watchers', 'space-trash', 'doc-trash', 'doc-conflicts',
  'trash-settings', 'team-projects', 'automation-run',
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
  useEffect(() => countOnReturn(queryClient), [queryClient])
  useEffect(() => {
    // The version of what this person may read, as `GET /v1/me` last told it: a read of the screens that was sent before
    // that answer is read again, and one sent after it is as current as a `user.ready` with the same version says. The
    // cached answer may be minutes old (PFI-201); the failure then is one catch-up read more, never one less.
    const me = queryClient.getQueryData<Me>(queryKeys.me)
    let known: Known = { version: me?.accessVersion ?? null, at: queryClient.getQueryState(queryKeys.me)?.dataUpdatedAt ?? 0 }
    let first = true
    let heard = false
    const live = openLiveSocket({
      path: () => '/v1/ws/user',
      probe: () => api.me(),
      onDown: () => setNoticesUp(false),
      onFrame: (data) => {
        try {
          const frame = JSON.parse(data) as { type?: string; accessVersion?: unknown; conversationIds?: unknown }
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
            const readAtOnce = (query: Query) => ACCESS_DEPENDENT.has(String(query.queryKey[0]))
            if (catchUp === 'earlier-reads') markOutOfDate(queryClient, readAtOnce, (query) => readEarlier(query, seenAt))
            if (catchUp === 'everything') markOutOfDate(queryClient, (query) => (readAtOnce(query) && !ofOneProject(query)) || administration(query))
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
              // An open administration screen of a person who may have lost the role is not left showing what it showed.
              void queryClient.invalidateQueries({ predicate: administration })
              // A role given or taken ends this socket: an open Ticket (one this person may no longer read answers "not found")
              // is read again, also when no Board socket of its Project is open.
              void queryClient.invalidateQueries({ queryKey: queryKeys.all.ticket })
              // The same for the lists a Project role or a Team gives or takes (an open Doc page has its own socket).
              void queryClient.invalidateQueries({ predicate: (query) => ACCESS_LISTS.has(String(query.queryKey[0])) && !ofOneProject(query) })
              // The Board, the saved views and the side list of one Project read that Project. A person let out of it is told by
              // the Space, and those reads would answer "not found" in the same moment (PFI-178): they are read again once the
              // Space has answered, and not at all for a Project it no longer lists (the answer stays marked old, for the day the
              // person is let in again). Only a Space answered for this catch-up counts: when that read failed or does not come,
              // they are read as they were.
              void settledOrAfter(spaceRead, SPACE_WAIT_MS).then(() => {
                void queryClient.invalidateQueries({ predicate: (query) => ofOneProject(query) && !ofLostProject(queryClient, query, startedAt) })
                void queryClient.invalidateQueries({ predicate: (query) => ofLostProject(queryClient, query, startedAt), refetchType: 'none' })
              })
              announceAccessChanged()
            }
            // What may be out of date is marked: the times of `freshness.ts` hold again.
            setNoticesUp(true)
            heard = true
          }
          if (frame.type === 'unread.changed') {
            // A message came to a conversation this person counts unread messages of: the side list and the tab title count
            // again, without reading the Space (PFI-222). The screens do not re-check access for this (that is what
            // `space.changed` is for).
            const ids = frame.conversationIds
            unreadChanged(queryClient, Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : undefined)
          }
          if (frame.type === 'space.changed') {
            // Put into a private channel or left one, or a place archived, trashed or restored: every Workspace's channel list
            // is read again, and so are the recent visits (a trashed place leaves them, a restored one comes back).
            markOutOfDate(queryClient, (query) => query.queryKey[0] === queryKeys.all.space[0] || PLACE_LISTS.has(String(query.queryKey[0])))
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
            void queryClient.invalidateQueries({ predicate: (query) => PLACE_LISTS.has(String(query.queryKey[0])) })
            announceAccessChanged()
          }
        } catch {
          // A malformed frame is ignored; the next poll catches up.
        }
      },
    })
    return () => {
      // No socket, no notice. One that was never ready says nothing about what was read (a mount taken down at once).
      if (heard) setNoticesUp(false)
      live.close()
    }
  }, [queryClient])
}
