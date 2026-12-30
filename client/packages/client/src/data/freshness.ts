/**
 * How long an answer of the server is taken as current (PFI-201). Within it, mounting a screen, moving between sections
 * and coming back to the tab read nothing; after it they read again. A socket notice or an explicit invalidation reads at
 * once, whatever the age. Focus and reconnect refetch stay ON: they are the only repair for what no socket pushes and for
 * a socket that died without telling (the machine slept, the network changed).
 *
 * What refreshes a query (socket notice / own write / focus or mount once older than the time named):
 *
 *   query                    | pushed by                                                   | otherwise
 *   -------------------------+-------------------------------------------------------------+-------------------------------
 *   me                       | session events only: sign-in, profile, e-mail, photo, MFA;  | COVERED; the sign-in gate
 *                            | any 401 ends the session                                    | always asks
 *   project-board            | Project socket; user socket when access changed             | COVERED
 *   doc-tree (Workspace)     | own writes; user socket (docs.changed, ready, access        | COVERED; a mount reads it unless
 *                            | change); open Doc page's socket                             | another list on screen keeps it
 *   doc-tree (Project)       | the same                                                    | COVERED
 *   server-info              | nothing changes it while the server runs                    | COVERED
 *   space                    | user socket (space/unread changed, ready)                   | DEFAULT: reads from another
 *                            |                                                             | device are not pushed: coming
 *                            |                                                             | back to a current Space counts
 *                            |                                                             | its conversations (spaceCounts)
 *   inbox, inbox-unread      | user socket (inbox.changed, ready)                          | DEFAULT and the Inbox poll
 *   ticket, planning,        | Project socket, while a Project screen is open              | DEFAULT
 *   schedule, calendar, …    |                                                             |
 *   doc, doc comments        | Doc socket                                                  | DEFAULT
 *   workspaces, admin-*      | own writes; user socket when access changed                 | DEFAULT
 *   what carries a right:    | own writes; user socket when access changed (what is on     | DEFAULT
 *   pins, dependencies,      | screen is read; of a Project no longer listed, nothing)     |
 *   comments, planning, …    |                                                             |
 *   favorites,               | own writes only; a title they show: a Ticket or Doc answer  | DEFAULT
 *                            | that disagrees (`namedTitles.ts`)                           |
 *   scope lists, Doc home,   |                                                             |
 *   every other query        |                                                             |
 *
 * An answer is served as current only while the socket that would tell of a change is up. While the user socket is down
 * (from a close, a failed attempt included, until the next `user.ready` has been handled) the times of the table do not
 * hold: a screen that mounts, or the tab coming back, reads again. Nothing is read because the socket went down,
 * so a short reconnect reads only what is mounted or focused in that time. A socket that dies without a close event is
 * down once it has been silent longer than its heartbeats allow (`liveSocket.ts`), also while a sleeping or hidden tab's
 * timers have not said so yet; with a server that sends none it counts as up. So does the time before the first connection
 * of a page has either answered or failed: counted as down, it would read the Workspace and the profile again during every
 * load.
 *
 * A change of access that no notice told (a trashed Ticket, an operator's command) is found by the version in the user
 * socket's heartbeat: the screens listed above are then read again within 15 s and up to 5 s more.
 *
 * Access taken or given: what no screen reads at once is still marked out of date, every key but the few that do not depend
 * on access (`ACCESS_FREE` in useUserSocket), on the user socket's catch-up and on `space.changed`.
 *
 * Own writes: any write of this tab marks the queries no screen is showing as out of date (without reading them), so the
 * next screen that shows one reads it, as it did before there was a freshness time (see `watchOwnWrites`).
 * The conversation timeline is not a query: it has its own cursor (conversations/live.tsx).
 */
export const DEFAULT_STALE_MS = 30_000
export const COVERED_STALE_MS = 5 * 60_000

let noticesUp = true
/** Until when the user socket is taken as alive (ms); null when its server sends no heartbeats. */
let aliveUntil: number | null = null

/** False once the user socket closed or was left, true once a `user.ready` is handled, or nothing is held any more. */
export function setNoticesUp(up: boolean): void {
  noticesUp = up
}

/** Told by the user socket at every frame: until when its silence still means "nothing changed". */
export function setNoticesAliveUntil(deadline: number | null): void {
  aliveUntil = deadline
}

/** Whether a change would be told now (see above). */
export const noticesCome = (): boolean => noticesUp && (aliveUntil === null || Date.now() <= aliveUntil)

/** The `staleTime` of an answer that is current for `ms` while a change to it would be told (see above). */
export const currentFor = (ms: number) => (): number => (noticesCome() ? ms : 0)
