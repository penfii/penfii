import { useEffect } from 'react'
import { partialMatchKey, useQueryClient, type Query, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { queryKeys } from '../../data/queryKeys'
import type { Me, ReceivedFrame, UserFrame } from '@penfii/contracts'
import { restartFirstReads } from '../../data/firstReads'
import { setNoticesAliveUntil, setNoticesUp } from '../../data/freshness'
import { isApiError } from '@penfii/api-client'
import { boardsFollowSpace, versionCatchUp } from './versionCatchUp'
import { announceAccessChanged } from './accessChanged'
import { SPACE_WAIT_MS, catchUpFor, ofLostProject, ofOneProject, readEarlier, settledOrAfter, trackFetchStarts, type Known } from '../../data/accessCatchUp'
import { openLiveSocket } from '../../realtime/liveSocket'
import { connectionDown, connectionReady, watchConnection } from '../../realtime/connectionStatus'
import { retryFailedReads } from '../../realtime/retryFailed'
import { wakeReads } from '../../realtime/retryRead'
import { countOnReturn, unreadChanged } from './spaceCounts'
import { readyGap } from './readyGap'
import { listReads } from './listNotices'
import { readMe } from '../../data/pendingLogout'

/**
 * One socket for the signed-in person. It only says "your Inbox changed", "your channels changed", "your unread counts changed",
 * or that the work lists or a Doc tree of a Workspace changed; the page then asks the
 * API, so nothing private travels on the socket. A missed notice heals on focus or the next poll. Connecting, waiting
 * between attempts, stopping and dropping a connection that fell silent are `openLiveSocket`'s.
 *
 * Some changes of access have no notice (a Ticket trashed or moved, an operator's command). The server's heartbeat carries
 * the version of what the person may read, and a version that moved is caught up on (`versionCatchUp`).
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
  // Open history windows: past texts, and the references in them, must not stay after access ends (PFI-346).
  'doc-versions', 'doc-version', 'doc-records', 'doc-record', 'ticket-history', 'ticket-revision', 'ticket-snapshot',
])
/** What a Project or channel archived, put into the trash or restored changes at once: the lists that show places, and the Workspace's own archive and trash of them. */
const PLACE_LISTS: ReadonlySet<string> = new Set(['recent-visits', 'recent-visit-settings', 'space-trash', 'space-archive'])

/** Everything a `user.ready` can read again because access may have changed. */
const ACCESS_DEPENDENT: ReadonlySet<string> = new Set([...ACCESS_LISTS, queryKeys.all.space[0], queryKeys.all.inbox[0], queryKeys.all.inboxUnread[0], queryKeys.all.ticket[0]])

/** A connection that has not said `user.ready` this long after it was started is taken as dead. */
const READY_WITHIN_MS = 35_000

/**
 * What a version that moved in a heartbeat reads at once: the Space, the lists, the administration and an open Ticket (with
 * its child list) or Doc. The Board is left to `boardsFollowSpace`: a version is the whole Workspace's, and most moves do not touch it.
 */
const readOnNewVersion = (query: Query) => {
  const root = String(query.queryKey[0])
  return (ACCESS_LISTS.has(root) && root !== 'project-board') || root === queryKeys.all.space[0] || root === queryKeys.all.ticket[0]
    || root === queryKeys.all.ticketChildren[0] || root === 'doc' || administration(query)
}

/** A catch-up that has not ended by now gives way to the next one: a read that never settles must not stop them all. */
const RUN_LIMIT_MS = 60_000
/** How many heartbeats ask again for what one catch-up failed to read. After that it stays marked, for focus or the next version. */
const RETRIES = 5

/**
 * A read that failed for a passing reason (no answer, a timeout, too many requests, the server) and still shows what it had.
 * One with nothing to show has its own error screen and retry, which must not flip back to "loading" every heartbeat.
 */
const failedForNow = ({ state }: Query) => {
  const { error } = state
  return state.status === 'error' && state.data !== undefined && state.fetchStatus === 'idle'
    && (!isApiError(error) || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)
}

/** What a version that moved reads (`run`), and what of it is asked again at later heartbeats when it failed (`retry`). */
export function versionReads(queryClient: QueryClient, boards: ReturnType<typeof boardsFollowSpace>, announce: () => void) {
  const failed = new Set<string>()
  let left = 0
  const remember = (since: number) => {
    const ours = (query: Query) => (readOnNewVersion(query) || query.queryKey[0] === 'project-board') && failedForNow(query) && query.state.errorUpdatedAt >= since
    for (const query of queryClient.getQueryCache().findAll({ predicate: ours })) failed.add(query.queryHash)
  }
  /**
   * Remembers what of the reads of one catch-up failed: when they are over, or at the run's limit, and then each read still
   * on its way when it fails. Nothing once another catch-up has taken over.
   */
  const settle = async (mine: number, since: number, done: Promise<unknown>) => {
    await settledOrAfter(done, RUN_LIMIT_MS)
    if (mine !== latest) return
    left = RETRIES
    remember(since)
    const late = () => { if (mine === latest) remember(since) }
    const onTheWay = (query: Query) => readOnNewVersion(query) || query.queryKey[0] === 'project-board'
    for (const query of queryClient.getQueryCache().findAll({ predicate: onTheWay, fetchStatus: 'fetching' })) void query.fetch().then(undefined, late)
  }
  // Which catch-up is the latest: what an older one failed to read is not asked again.
  let latest = 0
  const reset = () => {
    latest += 1
    failed.clear()
    left = 0
  }
  return {
    /** A new connection whose own catch-up reads everything again. */
    reset,
    /** The reads of a catch-up made elsewhere (`user.ready`), sent at `since` and over when `done` is. */
    follow(since: number, done: Promise<unknown>) {
      void settle(latest, since, done)
    },
    async run() {
      const startedAt = Date.now()
      reset()
      announce()
      if (document.visibilityState === 'hidden') {
        // Nobody is looking: everything is marked, and coming back to the tab reads what it shows.
        boards.clear()
        boards.forget()
        markOutOfDate(queryClient, () => false)
        return
      }
      const mine = latest
      boards.hold(startedAt)
      // A first read sent before the change would be taken as its result (PFI-251).
      restartFirstReads(queryClient, readOnNewVersion)
      markOutOfDate(queryClient, (query) => readOnNewVersion(query) && !ofOneProject(query))
      const spaceRead = queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
      const others = queryClient.invalidateQueries({ predicate: (query) => readOnNewVersion(query) && !ofOneProject(query) && query.queryKey[0] !== queryKeys.all.space[0] })
      // As for `user.ready` (PFI-178): the reads of one Project wait for the Space, and are not sent for a lost one.
      const lost = (query: Query) => ofLostProject(queryClient, query, startedAt)
      const ofProjects = settledOrAfter(spaceRead, SPACE_WAIT_MS).then(() => {
        void queryClient.invalidateQueries({ predicate: lost, refetchType: 'none' })
        return queryClient.invalidateQueries({ predicate: (query) => readOnNewVersion(query) && ofOneProject(query) && !lost(query) })
      })
      await settle(mine, startedAt, Promise.allSettled([spaceRead.finally(boards.compare), others, ofProjects]))
    },
    retry() {
      if (document.visibilityState === 'hidden') return
      // Another read may have brought the Space a catch-up is still waiting for; without one pending this asks nothing.
      const mine = latest
      const comparedAt = Date.now()
      void boards.compare().then(() => { if (mine === latest) remember(comparedAt) })
      if (left === 0) return
      const again = new Set(queryClient.getQueryCache().findAll({ type: 'active', predicate: (query) => failed.has(query.queryHash) && failedForNow(query) }))
      if (again.size === 0) return
      left -= 1
      const startedAt = Date.now()
      void queryClient.refetchQueries({ type: 'active', predicate: (query) => again.has(query) }).then(boards.compare).then(() => remember(startedAt))
    },
  }
}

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
    const stopWatching = watchConnection()
    const onOnline = () => retryFailedReads(queryClient)
    window.addEventListener('online', onOnline)
    let known: Known = { version: me?.accessVersion ?? null, at: queryClient.getQueryState(queryKeys.me)?.dataUpdatedAt ?? 0 }
    let first = true
    let heard = false
    const boards = boardsFollowSpace(queryClient)
    let announceWhenSeen: (() => void) | null = null
    const announce = () => {
      if (document.visibilityState !== 'hidden') return announceAccessChanged()
      if (announceWhenSeen) return
      announceWhenSeen = () => {
        if (document.visibilityState === 'hidden') return
        document.removeEventListener('visibilitychange', announceWhenSeen!)
        announceWhenSeen = null
        announceAccessChanged()
      }
      document.addEventListener('visibilitychange', announceWhenSeen)
    }

    const reads = versionReads(queryClient, boards, announce)
    const lists = listReads(queryClient, (queryKey, part) => markOutOfDate(queryClient, () => false, (query) => partialMatchKey(query.queryKey, queryKey) && (part?.predicate(query) ?? true)))
    // Reads Doc trees. While the Space is being read the tree of one Project waits for its answer and is not read for a
    // Project it no longer lists: a Project just trashed, or one the person was let out of, would answer "not found".
    const readTrees = (queryKey: QueryKey, spaceRead: Promise<unknown> | null) => {
      if (!spaceRead) return lists.read(queryKey)
      const startedAt = Date.now()
      lists.read(queryKey, { name: 'of the Workspace', predicate: (query) => !ofOneProject(query) })
      void settledOrAfter(spaceRead, SPACE_WAIT_MS).then(() => {
        const lost = (query: Query) => partialMatchKey(query.queryKey, queryKey) && ofLostProject(queryClient, query, startedAt)
        lists.read(queryKey, { name: 'of a Project', predicate: (query) => ofOneProject(query) && !lost(query) })
        void queryClient.invalidateQueries({ predicate: lost, refetchType: 'none' })
      })
    }
    /** The read of the Space that is on its way, if one is. */
    const spaceOnTheWay = () => (queryClient.isFetching({ queryKey: queryKeys.all.space }) > 0
      ? queryClient.invalidateQueries({ queryKey: queryKeys.all.space }, { cancelRefetch: false })
      : null)
    const versions = versionCatchUp((version) => {
      known = { version, at: Date.now() }
      return reads.run()
    }, reads.retry, boards.snapshot)

    const live = openLiveSocket({
      path: () => '/v1/ws/user',
      probe: () => readMe(),
      onDown: () => {
        setNoticesUp(false)
        connectionDown()
      },
      onAliveUntil: setNoticesAliveUntil,
      ready: { type: 'user.ready', withinMs: READY_WITHIN_MS },
      onFrame: (data) => {
        try {
          const frame = JSON.parse(data) as ReceivedFrame<UserFrame>
          if (frame.type === 'inbox.changed') {
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inbox })
            void queryClient.invalidateQueries({ queryKey: queryKeys.all.inboxUnread })
          }
          if (frame.type === 'user.ready') {
            // On the first one: picked before anything here sends a read. With the version unchanged, what was read before
            // `/v1/me` answered is read again below; a version that moved or is unknown reads everything anyway.
            const gap = first && catchUpFor(known, frame.accessVersion, true) === 'earlier-reads'
              ? readyGap(queryClient, Date.now(), (query) => ACCESS_DEPENDENT.has(String(query.queryKey[0])) && readEarlier(query, known.at))
              : null
            connectionReady()
            wakeReads()
            retryFailedReads(queryClient)
            // Reads can finish before this socket is ready, and a change in that gap has no open socket to deliver its
            // notice (the same after a reconnect). The server says whether access changed: the version it sends now is
            // compared with the last one seen, so an unchanged version needs no read of what depends on access.
            const catchUp = catchUpFor(known, frame.accessVersion, first)
            const startedAt = Date.now()
            const reconnected = !first
            const seenAt = known.at
            known = { version: typeof frame.accessVersion === 'string' ? frame.accessVersion : null, at: Date.now() }
            first = false
            versions.ready(known.version)
            // A reconnect with the version unchanged reads none of what a catch-up still owes: it stays owed.
            if (catchUp !== 'notices') {
              reads.reset()
              boards.forget()
              boards.clear()
            }
            if (catchUp !== 'notices') {
              // A first read of the Space still on the wire that was sent before the change (or before the version was seen) can
              // be answered as before it: a person let out of the Workspace while the page opened is shown it as a member. Asked
              // again below it would only be waited for, as a read is started anew only for a query that already has an answer;
              // so it is dropped first (its caller gets the new answer) and the Space is read afresh.
              restartFirstReads(queryClient, (query) => partialMatchKey(query.queryKey, queryKeys.all.space)
                && (catchUp === 'everything' || readEarlier(query, seenAt)))
            }
            const readAtOnce = (query: Query) => ACCESS_DEPENDENT.has(String(query.queryKey[0]))
            if (catchUp === 'earlier-reads') markOutOfDate(queryClient, readAtOnce, (query) => readEarlier(query, seenAt))
            if (catchUp === 'everything') markOutOfDate(queryClient, (query) => (readAtOnce(query) && !ofOneProject(query)) || administration(query))
            if (catchUp === 'earlier-reads') {
              // Only an answer that was read before the version was seen can be out of date; a read in flight is left alone.
              void queryClient.invalidateQueries({ predicate: (query) => ACCESS_DEPENDENT.has(String(query.queryKey[0])) && readEarlier(query, seenAt) })
            }
            gap?.()
            let spaceRead: Promise<unknown> = Promise.resolve()
            if (catchUp !== 'earlier-reads') {
              // A reconnect may have missed a notice that is not about access: an Inbox item, an unread count.
              spaceRead = queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
              void queryClient.invalidateQueries({ queryKey: queryKeys.all.inbox })
              void queryClient.invalidateQueries({ queryKey: queryKeys.all.inboxUnread })
            }
            // Notices sent while there was no socket are lost, and a change of content moves no version. A catch-up of
            // `everything` reads these lists below. A Project trashed meanwhile moves no version either: the trees wait for
            // the Space.
            if (reconnected && catchUp !== 'everything') {
              lists.read(queryKeys.all.scopeDataset)
              lists.read(['home-work'])
              readTrees(['doc-tree'], catchUp === 'earlier-reads' ? spaceOnTheWay() : spaceRead)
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
            // What fails of this catch-up is asked again at a later heartbeat, as after a version that moved in one.
            if (catchUp !== 'notices') {
              reads.follow(startedAt, settledOrAfter(spaceRead, SPACE_WAIT_MS)
                .then(() => Promise.allSettled(queryClient.getQueryCache().findAll({ fetchStatus: 'fetching' }).map((query) => query.fetch()))))
            }
            // What may be out of date is marked: the times of `freshness.ts` hold again.
            setNoticesUp(true)
            heard = true
          }
          if (frame.type === 'user.heartbeat') {
            versions.heartbeat(frame.accessVersion)
            // A version says the server read its database for this beat: it can answer again.
            if (frame.accessVersion !== undefined) retryFailedReads(queryClient)
          }
          if (frame.type === 'unread.changed') {
            // A message came to a conversation this person counts unread messages of: the side list and the tab title count
            // again, without reading the Space (PFI-222). The screens do not re-check access for this (that is what
            // `space.changed` is for).
            const ids = frame.conversationIds
            unreadChanged(queryClient, Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : undefined,
              typeof frame.workspaceId === 'string' ? frame.workspaceId : undefined)
          }
          if (frame.type === 'work.changed' && typeof frame.workspaceId === 'string') {
            lists.read([...queryKeys.all.scopeDataset, frame.workspaceId])
            lists.read(queryKeys.homeWork(frame.workspaceId))
          }
          if (frame.type === 'docs.changed' && typeof frame.workspaceId === 'string') readTrees(queryKeys.all.docTree(frame.workspaceId), spaceOnTheWay())
          if (frame.type === 'space.changed') {
            // Put into a private channel or left one, or a place archived, trashed or restored: every Workspace's channel list
            // is read again, and so are the recent visits (a trashed place leaves them, a restored one comes back).
            markOutOfDate(queryClient, (query) => query.queryKey[0] === queryKeys.all.space[0] || PLACE_LISTS.has(String(query.queryKey[0])))
            const spaceRead = queryClient.invalidateQueries({ queryKey: queryKeys.all.space })
            lists.read(queryKeys.all.scopeDataset)
            lists.read(['home-work'])
            readTrees(['doc-tree'], spaceRead)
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
      setNoticesAliveUntil(null)
      versions.stop()
      lists.stop()
      if (announceWhenSeen) document.removeEventListener('visibilitychange', announceWhenSeen)
      live.close()
      stopWatching()
      window.removeEventListener('online', onOnline)
    }
  }, [queryClient])
}
