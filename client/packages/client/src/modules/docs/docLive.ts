import { useEffect } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { isNotFound } from '@penfii/api-client'
import type { DocPage, DocFrame, ReceivedFrame } from '@penfii/contracts'
import { api } from '../../api'
import { restartFirstReads } from '../../data/firstReads'
import { queryKeys } from '../../data/queryKeys'
import { invalidateOnNotice, tabHidden } from '../../data/hiddenTab'
import { backoffMs, openLiveSocket } from '../../realtime/liveSocket'

/** Notices of one burst (a Save sends a few) are read once: the page is read this long after the last of them. */
const SETTLE_MS = 150

type Frame = ReceivedFrame<DocFrame>

/**
 * Keeps an open Doc page current. The server tells the socket of a page that it changed (a Save, the title, the
 * width, who may read it, a Version, a comment, the deletion) and nothing else: no content travels on it. The page is then read
 * again through the ordinary API, so what a person sees is always what that API says for them now, and a person who
 * lost the page learns it as the page's own 404.
 *
 *  - Notices that arrive together, repeat, or come in another order are read as one read, and a notice that arrives
 *    while a read is under way is followed by exactly one more read.
 *  - A connection that opens again reads once, whatever it missed while it was closed.
 *  - `doc.gone` (deleted, or this person lost it) closes the socket at once, so it does not try to come back to a page that
 *    answers 404 before the read has said so; if the read finds the page readable after all, the socket is opened again.
 *  - In a tab nobody looks at, a change is marked and read when the tab is seen. A page that is gone, or that the person
 *    may have lost, is read at once all the same (PFI-325). So is one whose automatic records are open: they are for who may
 *    edit the page, and only the read says that this has ended (PFI-357).
 *  - What a read cannot change is not touched: the saved document is replaced in the cache and nothing else. A draft
 *    being edited lives apart from it (`DocPageView` keeps its own draft and base revision).
 *  - Reading is the page's own doing, not a person's: the API client marks it as background once the person has
 *    been idle, so it never keeps a long session alive.
 */
export function startDocLive(queryClient: QueryClient, docId: string, workspaceId: string): () => void {
  const key = queryKeys.doc(docId)
  let timer = 0
  let running = false
  let again = false
  let stopped = false
  let closedByGone = false
  let failures = 0
  let retry = 0
  // A notice came while nobody looked: the page is read when the tab is seen again (PFI-325).
  let unread = false
  // The server said the page is gone, or the socket was refused: its text must not wait for the tab to be seen.
  let lost = false

  const read = async () => {
    if (stopped) return
    if (running) {
      again = true
      return
    }
    running = true
    const before = queryClient.getQueryData<DocPage>(key)
    const beforeUpdatedAt = queryClient.getQueryState(key)?.dataUpdatedAt
    try {
      await queryClient.refetchQueries({ queryKey: key, exact: true }, { cancelRefetch: false })
      const after = queryClient.getQueryData<DocPage>(key)
      const state = queryClient.getQueryState(key)
      // Query cancellation restores the old successful cache state. Schedule a new live read rather than treating that
      // restored snapshot as the answer to this socket notice.
      if (state?.status === 'success' && state.fetchStatus === 'idle' && state.dataUpdatedAt === beforeUpdatedAt) again = true
      // A read that failed leaves the page as it was, and no second notice comes for the change: it is read again.
      window.clearTimeout(retry)
      if (state?.status === 'error' && !isNotFound(state.error)) {
        failures += 1
        retry = window.setTimeout(schedule, backoffMs(failures, Math.random))
      } else failures = 0
      if (state?.status === 'success') lost = false
      if (state?.status === 'error' && isNotFound(state.error)) {
        // Deleted, or no longer readable by this person: the socket has nothing more to say.
        live.close()
        stopped = true
        return
      }
      // A page in the trash shows neither its comments nor what points at it, and both answer 404 there.
      // A notice may be about a comment (written, edited or deleted by someone): the comments are read again as well, through
      // their own query, which asks the same API as any other read.
      if (state?.status === 'success' && !after?.trash) void queryClient.invalidateQueries({ queryKey: queryKeys.docComments(docId) })
      // Or about who is on the page: an open sharing dialog reads the list again and says it changed.
      if (state?.status === 'success') {
        const participants = queryKeys.docParticipants(docId)
        // A first read still on the wire may be older than the notice.
        restartFirstReads(queryClient, (query) => query.queryKey[0] === participants[0] && query.queryKey[1] === docId)
        void queryClient.invalidateQueries({ queryKey: participants })
      }
      if (closedByGone && state?.status === 'success') {
        // The page is readable after all (a notice raced with a change that gave it back): follow it again.
        closedByGone = false
        live = connect()
      }
      // The tree shows the title, the place (Project and parent) and who may read a page; History lists the Versions; references follow the content.
      if (before && after && (before.revisionNo !== after.revisionNo || before.title !== after.title || before.visibility !== after.visibility || before.projectId !== after.projectId || before.parentId !== after.parentId || before.latestVersionNo !== after.latestVersionNo || (before.trash === undefined) !== (after.trash === undefined))) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.all.docTrash(workspaceId) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) })
        if (!after.trash) void queryClient.invalidateQueries({ queryKey: queryKeys.all.docReferences })
      }
    } finally {
      running = false
      if (again && !stopped) {
        again = false
        schedule()
      }
    }
  }
  const showsRecords = () => [queryKeys.docRecords(docId), queryKeys.docRecord(docId)].some((queryKey) => queryClient.getQueryCache().findAll({ queryKey }).some((query) => query.state.data !== undefined))
  const schedule = () => {
    if (stopped) return
    if (!lost && tabHidden() && !showsRecords()) {
      unread = true
      // Out of date for whoever opens the page next, should this screen be left before the tab is seen.
      void invalidateOnNotice(queryClient, key)
      return
    }
    window.clearTimeout(timer)
    timer = window.setTimeout(() => void read(), SETTLE_MS)
  }

  const connect = () => openLiveSocket({
    path: () => `/v1/ws/docs/${docId}`,
    // The probe is the page itself: a person who may not open the socket (the page was deleted, access was taken
    // away) is answered 404 here and the socket stops trying.
    probe: () => api.getDoc(docId),
    onFrame: (data) => {
      let frame: Frame
      try {
        frame = JSON.parse(data) as Frame
      } catch {
        return
      }
      if (frame.docId !== undefined && frame.docId !== docId) return
      if (frame.type === 'doc.gone' && !closedByGone) {
        closedByGone = true
        live.close()
      }
      if (frame.type === 'doc.gone') lost = true
      // `doc.ready` is the first frame of every connection: what changed before it was subscribed (or while the
      // connection was down) is read now.
      if (frame.type === 'doc.ready' || frame.type === 'doc.changed' || frame.type === 'doc.gone') schedule()
    },
    onStop: () => {
      lost = true
      schedule()
    },
  })
  let live = connect()
  const online = () => { if (failures > 0) schedule() }
  window.addEventListener('online', online)
  const seen = () => {
    if (!unread || tabHidden()) return
    unread = false
    // At once, not after the settle wait: it joins the read that seeing the tab starts, so the page is read once.
    window.clearTimeout(timer)
    void read()
  }
  document.addEventListener('visibilitychange', seen)
  return () => {
    stopped = true
    window.clearTimeout(timer)
    window.clearTimeout(retry)
    window.removeEventListener('online', online)
    document.removeEventListener('visibilitychange', seen)
    live.close()
  }
}

/** The live updates of an open page. */
export function useDocLive(docId: string, workspaceId: string): void {
  const queryClient = useQueryClient()
  useEffect(() => startDocLive(queryClient, docId, workspaceId), [queryClient, docId, workspaceId])
}
