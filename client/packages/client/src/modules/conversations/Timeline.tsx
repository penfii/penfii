import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ConversationChange, Message } from '@penfii/contracts'
import { isApiError, isNotFound, newIdempotencyKey } from '@penfii/api-client'
import { readUntilAnswered } from '../../realtime/retryRead'
import { LoadFailed } from './LoadFailed'
import { api } from '../../api'
import { dayLabel } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { errorText } from '../../ui/errorText'
import { notify } from '../../design/notices'
import { useConversationLive } from './live'
import { MessageRow } from './MessageRow'
import { dedupeMessages, mergeMessages, openTimeline, presentMessage, type UnreadStart } from './messages'
import { TARGET_MESSAGE_PARAM } from './messageHref'
import { loadNewestOverlap, planTimelineSync, refreshOlderLoaded } from './realtime'
import { OutgoingRow } from './OutgoingRow'
import {
  applyAutoReadSuccess,
  applyManualUnread,
  applyStaleRead,
  clearManualUnread,
  initialReadState,
  type ReadState,
} from './readState'
import { useAutoRead } from './useAutoRead'
import { applyCounts } from '../attention/spaceCounts'
import type { OutboundAttempt } from './useOutboundMessage'
import { continuesGroup } from './group'
import { centerMessage, focusRow, revealMessage, startAtMessage, useFollowScroll, useKeepPlace, useShowOwnSend } from './scroll'
import { useChatDensity } from './chatPreferences'
import { useVisibleSeqs } from './useVisibleSeqs'
import { useShown } from './useShown'
import { noAnswer } from '../../ui/lostAnswer'

/** Loads the next page when scrolling brings it into view; re-keyed per page so a still-visible edge retriggers. */
export function PageSentinel({ root, onReach, newer = false }: { root: HTMLElement | null; onReach: () => void; newer?: boolean }) {
  const ref = useShown(root, 0, (_seq, shown) => {
    if (shown) onReach()
  })
  return <div ref={ref} className={newer ? 'newer-sentinel' : 'older-sentinel'} aria-hidden="true" />
}

export type TimelineHandle = {
  upsert: (message: Message) => void
  noteOwnSeq: (seq: number) => void
  noteReply: (rootId: string) => void
  /** Brings a loaded message into view and marks it for a moment; false when it is not loaded. */
  reveal: (messageId: string) => boolean
}

export function Timeline({
  ref,
  workspaceId,
  conversationId,
  currentUserId,
  channelRole,
  readOnly = false,
  names,
  showDmWarning,
  heading,
  threadBase,
  activeThreadId = null,
  attempt,
  onRetry,
  onMessages,
  onNotFound,
  targetMessageId = null,
  onLeaveTarget,
  watchMessageId = null,
  onWatchedInView,
}: {
  ref?: Ref<TimelineHandle>
  workspaceId: string
  conversationId: string
  currentUserId: string
  /** The person's role in the channel; a MANAGER may delete anyone's message. */
  channelRole?: string | null
  /** The channel is read-only (an archived Team): messages offer no action that writes. */
  readOnly?: boolean
  names: DisplayNames
  showDmWarning: boolean
  heading?: string
  threadBase?: string
  activeThreadId?: string | null
  attempt: OutboundAttempt | null
  onRetry: () => void
  /** Told what is on screen, each time it changes. */
  onMessages?: (messages: Message[]) => void
  onNotFound: () => void
  /** A message to open in place (from a link aimed at it); a reply opens around its thread root. */
  targetMessageId?: string | null
  /** Back to the latest messages: the address stops aiming at a message. */
  onLeaveTarget?: () => void
  /** A message whose being on screen is reported (the open thread's first message). */
  watchMessageId?: string | null
  onWatchedInView?: (inView: boolean) => void
}) {
  const { locale, t } = useI18n()
  const queryClient = useQueryClient()
  const live = useConversationLive()
  const publishRef = useRef(live.publish)
  publishRef.current = live.publish
  const onNotFoundRef = useRef(onNotFound)
  onNotFoundRef.current = onNotFound
  const [messages, setMessages] = useState<Message[]>([])
  useEffect(() => { onMessages?.(messages) }, [messages, onMessages])
  const messagesRef = useRef<Message[]>([])
  messagesRef.current = messages
  const [hasOlder, setHasOlder] = useState(false)
  // An older message was opened in place and the messages after the loaded ones are not loaded: live messages are not
  // appended across that gap, and the newest loaded message is not the newest one.
  const [hasNewer, setHasNewerState] = useState(false)
  const hasNewerRef = useRef(false)
  const setHasNewer = useCallback((value: boolean) => {
    hasNewerRef.current = value
    setHasNewerState(value)
  }, [])
  const [anchorId, setAnchorId] = useState<string | null>(null)
  // A message to bring into view once it is on screen: centred (an opened message) or at the top (the first unread).
  const revealPending = useRef<{ id: string; start: boolean } | null>(null)
  // M49: the first unread message as the conversation was opened; the "new messages" line stays before it.
  const [unreadLineId, setUnreadLineId] = useState<string | null>(null)
  const newerRequested = useRef<number | null>(null)
  const onLeaveTargetRef = useRef(onLeaveTarget)
  onLeaveTargetRef.current = onLeaveTarget
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [historyAttempt, setHistoryAttempt] = useState(0)
  /** The person pressed retry: what follows takes the keyboard, the messages or the button again. */
  const pressedRetry = useRef(false)
  const abortReads = useRef(new AbortController())
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  // L29: the way back to the first unread message is offered only while its line is out of view above.
  const [unreadLine, setUnreadLine] = useState<HTMLElement | null>(null)
  const [lineAbove, setLineAbove] = useState(false)
  useEffect(() => {
    setLineAbove(false)
    if (!unreadLine || !scrollRoot || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver((entries) => {
      // A busy page delivers the records of several frames at once, oldest first: the last one is the line's place now.
      const entry = entries[entries.length - 1]
      if (!entry) return
      const top = entry.rootBounds?.top ?? scrollRoot.getBoundingClientRect().top
      setLineAbove(!entry.isIntersecting && entry.boundingClientRect.bottom <= top)
    }, { root: scrollRoot })
    observer.observe(unreadLine)
    return () => observer.disconnect()
  }, [unreadLine, scrollRoot])
  const [ownSeqs, setOwnSeqs] = useState<number[]>([])
  // The one message row the Tab key stops at (PFI-159): the one that last had the focus, else the newest.
  const [rovingId, setRovingId] = useState<string | null>(null)
  const [read, setRead] = useState<ReadState | null>(null)
  const [generation, setGeneration] = useState<number | null>(null)
  const [title, setTitle] = useState<string | null>(null)
  const snapshotEpoch = useRef(0)
  const loadGeneration = useRef(0)
  const historyReady = useRef(false)
  const olderRequested = useRef<number | null>(null)
  const appliedCount = useRef(0)
  const applyChain = useRef(Promise.resolve())
  const visible = useVisibleSeqs()
  const follow = useFollowScroll(scrollRoot, messages.length, conversationId)
  const followRef = useRef(follow)
  followRef.current = follow
  useShowOwnSend(follow, conversationId, attempt?.phase)
  // Switching the chat density changes every row's height: the reader stays on the message they were reading.
  useKeepPlace(scrollRoot, useChatDensity()[0])

  // An opened message is brought into view once its surroundings are on screen (after the list's own scroll handling).
  useLayoutEffect(() => {
    const pending = revealPending.current
    if (!pending || !scrollRoot) return
    if (pending.start ? startAtMessage(scrollRoot, pending.id) : centerMessage(scrollRoot, pending.id)) {
      revealPending.current = null
      followRef.current.settle()
      // A message a link opened takes the keyboard focus (PFI-158); the first unread one only scrolls into place.
      if (!pending.start) focusRow(scrollRoot, pending.id)
    }
  }, [messages, scrollRoot])

  // The way back to the newest messages, and what was sent before it was taken.
  const toLatestRef = useRef(() => undefined as void)
  const sentAhead = useRef<{ generation: number; messages: Message[] }>({ generation: 0, messages: [] })
  const upsert = useCallback((message: Message) => {
    // A new message (one's own, just sent) belongs after the newest one; with an older stretch open it is reached by
    // going back to the latest messages (with or without a link's target), never appended across the gap.
    if (hasNewerRef.current && !messagesRef.current.some((item) => item.id === message.id)) {
      // Kept until the newest page is in: with two quick sends the page read first may be older than the second.
      if (sentAhead.current.generation !== loadGeneration.current) sentAhead.current = { generation: loadGeneration.current, messages: [] }
      sentAhead.current.messages.push(presentMessage(message))
      toLatestRef.current()
      return
    }
    snapshotEpoch.current += 1
    setMessages((current) => mergeMessages(current, [presentMessage(message)]))
  }, [])
  const noteOwnSeq = useCallback((seq: number) => {
    follow.pin()
    setOwnSeqs((current) => (current.includes(seq) ? current : [...current, seq]))
  }, [follow])
  const noteReply = useCallback((rootId: string) => {
    snapshotEpoch.current += 1
    setMessages((current) => current.map((message) => (
      message.id === rootId ? { ...message, replyCount: message.replyCount + 1, lastReplyAt: new Date().toISOString() } : message
    )))
  }, [])
  const reveal = useCallback((messageId: string) => {
    if (!scrollRoot || !messagesRef.current.some((message) => message.id === messageId)) return false
    revealMessage(scrollRoot, messageId)
    return true
  }, [scrollRoot])
  useImperativeHandle(ref, () => ({ upsert, noteOwnSeq, noteReply, reveal }), [noteOwnSeq, noteReply, reveal, upsert])

  const changesRef = useRef(live.changes)
  changesRef.current = live.changes

  useEffect(() => {
    publishRef.current(messages)
  }, [messages])

  const applyBatch = useCallback((batch: readonly ConversationChange[], gen: number) => {
    if (batch.length === 0 || gen !== loadGeneration.current) return Promise.resolve()
    const { signal } = abortReads.current
    // The whole batch is done again until it has been read: the chain keeps the batches behind it in order.
    return readUntilAnswered(async () => {
        if (hasNewerRef.current) {
          // An older stretch is open: only the messages on screen are refreshed; new ones wait for the way back to the latest.
          const loaded = messagesRef.current
          const plan = planTimelineSync(loaded, [], batch)
          const refreshed: Message[] = []
          for (const id of plan.refreshLoadedIds) {
            const current = loaded.find((message) => message.id === id)
            if (!current) continue
            const page = dedupeMessages(await api.listMessages(conversationId, { beforeSeq: current.streamSeq + 1, limit: 1 }))
            const updated = page.find((message) => message.id === id)
            if (updated) refreshed.push(updated)
          }
          if (gen !== loadGeneration.current || refreshed.length === 0) return
          setMessages((current) => mergeMessages(current, refreshed))
          return
        }
        const fetched = await loadNewestOverlap(conversationId, messagesRef.current)
        if (gen !== loadGeneration.current) return
        const loaded = messagesRef.current
        const plan = planTimelineSync(loaded, fetched, batch)
        const extra: Message[] = []
        for (const id of plan.refreshLoadedIds) {
          const current = loaded.find((message) => message.id === id)
          if (!current) continue
          const page = dedupeMessages(await api.listMessages(conversationId, { beforeSeq: current.streamSeq + 1, limit: 1 }))
          const updated = page.find((message) => message.id === id)
          if (updated) extra.push(updated)
        }
        if (plan.refreshOlderReplyCounts) extra.push(...await refreshOlderLoaded(conversationId, loaded, fetched))
        if (gen !== loadGeneration.current) return
        const incoming = dedupeMessages([...fetched, ...extra])
        setMessages((current) => mergeMessages(current, incoming))
    }, signal).catch((caught: unknown) => {
      if (!signal.aborted && isNotFound(caught)) onNotFoundRef.current()
    })
  }, [conversationId])

  const schedule = useCallback((batch: readonly ConversationChange[]) => {
    const gen = loadGeneration.current
    applyChain.current = applyChain.current.then(() => applyBatch(batch, gen)).then(() => undefined, () => undefined)
  }, [applyBatch])

  useEffect(() => {
    const gen = ++loadGeneration.current
    abortReads.current.abort()
    const abort = new AbortController()
    abortReads.current = abort
    historyReady.current = false
    olderRequested.current = null
    newerRequested.current = null
    revealPending.current = null
    appliedCount.current = 0
    setMessages([])
    setHasOlder(false)
    setHasNewer(false)
    setAnchorId(null)
    setUnreadLineId(null)
    setLoading(true)
    setError(null)
    setLoadFailed(false)
    const conversation = live.snapshot
    if (live.snapshotError) {
      if (isNotFound(live.snapshotError)) onNotFoundRef.current()
      else setLoadFailed(true)
      setLoading(false)
      return () => abort.abort()
    }
    if (!conversation || conversation.id !== conversationId) return () => abort.abort()
    let cancelled = false
    const requestEpoch = snapshotEpoch.current
    setTitle(conversation.title)
    setGeneration(conversation.generation)
    setRead(initialReadState({
      generation: conversation.generation,
      readThroughSeq: conversation.readThroughSeq,
      manualUnreadFromSeq: conversation.manualUnreadFromSeq,
    }))
    // History is read after the snapshot, so it includes everything up to lastChangeSeq.
    // Changes that arrive while this read is in flight stay queued and are applied on top.
    // With a message aimed at, the history is read around it instead of from the newest end; without one, around the
    // first unread message (M49).
    const unreadStart: UnreadStart | null = conversation.manualUnreadFromSeq != null
      ? { fromSeq: conversation.manualUnreadFromSeq, manual: true, userId: currentUserId }
      : conversation.readThroughSeq != null
        ? { fromSeq: conversation.readThroughSeq + 1, manual: false, userId: currentUserId }
        : null
    const failed = () => {
      if (gen !== loadGeneration.current) return
      setLoadFailed(true)
      setLoading(false)
    }
    void readUntilAnswered(() => openTimeline(conversationId, targetMessageId, unreadStart), abort.signal, failed)
      .then((opened) => {
        if (cancelled || gen !== loadGeneration.current) return
        const loaded = opened.messages
        setLoadFailed(false)
        setMessages((current) => (requestEpoch === snapshotEpoch.current ? loaded : mergeMessages(current, loaded)))
        setHasOlder(opened.hasOlder)
        setHasNewer(opened.hasNewer)
        setAnchorId(opened.anchorId)
        // The conversation opens at the latest messages and says so; nothing of the message is shown.
        if (opened.missing) notify({ kind: 'info', message: t('timeline.targetMissing') })
        const firstUnreadId = opened.anchorId ? null : (opened.firstUnreadId ?? null)
        setUnreadLineId(firstUnreadId)
        if (opened.anchorId) revealPending.current = { id: opened.anchorId, start: false }
        else if (firstUnreadId) revealPending.current = { id: firstUnreadId, start: true }
        else followRef.current.pin()
        setLoading(false)
        const queued = changesRef.current.slice(appliedCount.current)
        appliedCount.current = changesRef.current.length
        historyReady.current = true
        if (queued.length > 0) schedule(queued)
      })
      .catch((caught: unknown) => {
        if (cancelled || gen !== loadGeneration.current) return
        if (isNotFound(caught)) onNotFoundRef.current()
        else failed()
      })
    return () => {
      cancelled = true
      abort.abort()
    }
  }, [conversationId, currentUserId, historyAttempt, live.snapshot, live.snapshotError, schedule, setHasNewer, t, targetMessageId])

  // After the person's own retry the focus goes to the messages, once they are there.
  useEffect(() => {
    if (!pressedRetry.current || loading || loadFailed || !scrollRoot) return
    pressedRetry.current = false
    const last = messagesRef.current[messagesRef.current.length - 1]
    if (last) focusRow(scrollRoot, last.id)
  }, [loading, loadFailed, messages, scrollRoot])

  function retryLoad() {
    pressedRetry.current = true
    setLoadFailed(false)
    setLoading(true)
    if (live.snapshot) setHistoryAttempt((count) => count + 1)
    else live.retrySnapshot()
  }

  useEffect(() => {
    if (!historyReady.current) return
    const fresh = live.changes.slice(appliedCount.current)
    if (fresh.length === 0) return
    appliedCount.current = live.changes.length
    schedule(fresh)
  }, [live.changes, schedule])

  const seenResync = useRef(0)
  useEffect(() => {
    if (live.resyncCount === seenResync.current) return
    seenResync.current = live.resyncCount
    // An older stretch that is open is not joined to the newest page (that would leave a gap in the list).
    if (live.resyncCount === 0 || !historyReady.current || hasNewerRef.current) return
    const gen = loadGeneration.current
    const { signal } = abortReads.current
    void readUntilAnswered(() => api.listMessages(conversationId, { limit: 50 }), signal)
      .then((page) => {
        if (gen !== loadGeneration.current) return
        setMessages((current) => mergeMessages(current, page))
      })
      .catch((caught: unknown) => {
        if (!signal.aborted && isNotFound(caught)) onNotFoundRef.current()
      })
  }, [conversationId, live.resyncCount])

  const postRead = useCallback(
    (body: Parameters<typeof api.markConversationRead>[1], key: string) => api.markConversationRead(conversationId, body, key),
    [conversationId],
  )
  const refreshGeneration = useCallback(async () => {
    try {
      const conversation = await api.getConversation(conversationId)
      setGeneration(conversation.generation)
      return conversation.generation
    } catch (caught) {
      if (isNotFound(caught)) onNotFoundRef.current()
      return null
    }
  }, [conversationId])

  const { bumpEpoch } = useAutoRead({
    active: read != null,
    generation: read?.generation ?? generation,
    readThroughSeq: read?.readThroughSeq ?? 0,
    visibleSeqs: visible.seqs,
    ownSeqs,
    loadedSeqs: messages.map((message) => message.streamSeq),
    hasOlder,
    hasNewer,
    manualUnread: read?.manualUnread ?? false,
    post: postRead,
    refreshGeneration,
    onSuccess: (result) => {
      if (result.readThroughSeq == null) return
      const readThroughSeq = result.readThroughSeq
      setRead((current) => (current ? applyAutoReadSuccess(current, { generation: result.generation, readThroughSeq }) : current))
      applyCounts(queryClient, workspaceId, [conversationId])
    },
    onStale: (nextGeneration) => {
      setRead((current) => (current ? applyStaleRead(current, nextGeneration) : current))
    },
  })

  async function loadOlder() {
    const oldest = messages[0]
    // One request per page boundary: a still-visible sentinel must not refetch the page being loaded.
    if (!oldest || olderRequested.current === oldest.streamSeq) return
    olderRequested.current = oldest.streamSeq
    const requestEpoch = snapshotEpoch.current
    follow.holdScroll()
    try {
      const page = await api.listMessages(conversationId, { beforeSeq: oldest.streamSeq, limit: 50 })
      if (requestEpoch !== snapshotEpoch.current) {
        olderRequested.current = null
        follow.releaseHold()
        return
      }
      setMessages((current) => mergeMessages(current, page))
      setHasOlder(page.length >= 50)
    } catch (caught) {
      olderRequested.current = null
      follow.releaseHold()
      if (isNotFound(caught)) onNotFound()
      else setError(errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    }
  }
  const loadOlderRef = useRef(loadOlder)
  loadOlderRef.current = loadOlder
  const reachTop = useCallback(() => void loadOlderRef.current(), [])

  async function loadNewer() {
    const newest = messages[messages.length - 1]
    if (!newest || newerRequested.current === newest.streamSeq) return
    newerRequested.current = newest.streamSeq
    const gen = loadGeneration.current
    follow.holdPosition()
    try {
      const page = await api.listMessages(conversationId, { afterSeq: newest.streamSeq, limit: 50 })
      if (gen !== loadGeneration.current) {
        follow.releaseHold()
        return
      }
      if (page.length === 0) follow.releaseHold()
      const merged = mergeMessages(messagesRef.current, page)
      setMessages((current) => mergeMessages(current, page))
      const more = page.length >= 50
      setHasNewer(more)
      if (more) return
      // Caught up with the latest: what arrived while the gap was open is read now, and live messages follow as usual.
      const fetched = await loadNewestOverlap(conversationId, merged)
      if (gen !== loadGeneration.current) return
      setMessages((current) => mergeMessages(current, fetched))
    } catch (caught) {
      newerRequested.current = null
      follow.releaseHold()
      if (isNotFound(caught)) onNotFound()
      else setError(errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    }
  }
  const loadNewerRef = useRef(loadNewer)
  loadNewerRef.current = loadNewer
  const reachBottom = useCallback(() => void loadNewerRef.current(), [])

  // The newest page in place of an older stretch (opened at the first unread message): reading it reads the rest (M49).
  async function loadLatest() {
    const gen = loadGeneration.current
    try {
      const page = dedupeMessages(await api.listMessages(conversationId, { limit: 50 }))
      if (gen !== loadGeneration.current) return
      snapshotEpoch.current += 1
      olderRequested.current = null
      newerRequested.current = null
      setMessages(sentAhead.current.generation === gen ? mergeMessages(page, sentAhead.current.messages) : page)
      setHasOlder(page.length >= 50)
      setHasNewer(false)
      follow.pin()
    } catch (caught) {
      if (isNotFound(caught)) onNotFound()
      else setError(errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    }
  }

  function jumpToLatest() {
    if (targetMessageId && onLeaveTargetRef.current) onLeaveTargetRef.current()
    else if (hasNewer) void loadLatest()
    else follow.jump()
  }

  // A message of one's own, sent from an older stretch (opened at the first unread one, or at a link), is shown the same way.
  toLatestRef.current = jumpToLatest

  function toFirstUnread() {
    if (scrollRoot && unreadLineId) startAtMessage(scrollRoot, unreadLineId)
  }

  function markUnread(fromSeq: number) {
    bumpEpoch()
    setRead((current) => (current ? applyManualUnread(current, fromSeq) : current))
    // The line moves to where the person marked, at once (CA-03).
    setUnreadLineId(messagesRef.current.find((message) => message.streamSeq >= fromSeq)?.id ?? null)
    void api.markConversationUnread(conversationId, { fromSeq }, newIdempotencyKey()).then(() => {
      // The side list counts it at once, not only after leaving the conversation (CA-03).
      applyCounts(queryClient, workspaceId, [conversationId])
    }, (caught: unknown) => {
      if (isNotFound(caught)) {
        setRead((current) => (current ? clearManualUnread(current) : current))
        onNotFound()
        return
      }
      if (isApiError(caught)) setError(noAnswer(caught) ? t('lost.done') : errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    })
  }

  const watched = watchMessageId ? messages.find((message) => message.id === watchMessageId) : undefined
  const watchedInView = watched ? visible.seqs.includes(watched.streamSeq) : false
  const onWatchedInViewRef = useRef(onWatchedInView)
  onWatchedInViewRef.current = onWatchedInView
  useEffect(() => {
    onWatchedInViewRef.current?.(watchedInView)
  }, [watchedInView])

  const own = new Set(ownSeqs)
  const unread =
    (read?.manualUnread ?? false) ||
    messages.some((message) => message.streamSeq > (read?.readThroughSeq ?? 0) && !own.has(message.streamSeq))
  const unreadFlag = !unread ? null : unreadLineId && lineAbove
    ? <button type="button" className="unread-flag" onClick={toFirstUnread}>{t('timeline.toFirstUnread')}</button>
    : <span className="unread-flag">{t('conversation.unread')}</span>
  let previousDay = ''
  const rowStop = rovingId !== null && messages.some((message) => message.id === rovingId) ? rovingId : messages[messages.length - 1]?.id
  // Opening a thread keeps the opened message, so the list does not jump back to the latest.
  const keepTarget = targetMessageId ? `?${TARGET_MESSAGE_PARAM}=${encodeURIComponent(targetMessageId)}` : ''

  return (
    <section className="transcript">
      {heading ? null : (
        <header className="transcript-head">
          <h2>{title || t('conversation.empty')}</h2>
          {unreadFlag}
        </header>
      )}
      {showDmWarning ? <p className="dm-warning">{t('dm.history')}</p> : null}
      {/* Under a heading of the page's own the mark floats over the top of the list: it comes and goes without moving a row (PFI-242). */}
      {heading && unreadFlag ? <header className="transcript-head is-floating">{unreadFlag}</header> : null}
      <div className="scroller" ref={setScrollRoot}>
        {hasOlder && !loading && messages.length > 0 ? (
          <PageSentinel key={messages[0]?.id} root={scrollRoot} onReach={reachTop} />
        ) : null}
        {loading ? <p>{t('loading')}</p> : null}
        {loadFailed && !loading ? <LoadFailed refocus={pressedRetry.current} onRetry={retryLoad} /> : null}
        {!loading && !loadFailed && messages.length === 0 ? <p>{t('timeline.empty')}</p> : null}
        {messages.map((message, index) => {
          const day = dayLabel(message.createdAt, locale)
          const separator = day && day !== previousDay
          if (separator) previousDay = day
          const previous = index > 0 ? messages[index - 1] : undefined
          const grouped = !separator && continuesGroup(previous, message)
          const base = threadBase ?? `/w/${workspaceId}/c/${conversationId}`
          return (
            <div key={message.id}>
              {separator ? <div className="day-sep"><span>{day}</span></div> : null}
              {message.id === unreadLineId ? (
                <div ref={setUnreadLine} className="unread-line" role="separator" aria-label={t('timeline.unreadLine')}><span>{t('timeline.unreadLine')}</span></div>
              ) : null}
              <MessageRow
                message={message}
                compact={grouped}
                currentUserId={currentUserId}
                channelRole={channelRole}
                readOnly={readOnly}
                names={names}
                scrollRoot={scrollRoot}
                onVisible={visible.setVisible}
                onMessage={upsert}
                onNotFound={onNotFound}
                onManualUnread={markUnread}
                threadHref={`${base}/t/${message.id}${keepTarget}`}
                threadActive={message.id === activeThreadId}
                targeted={message.id === anchorId && anchorId === targetMessageId}
                tabbable={message.id === rowStop}
                onFocusRow={() => setRovingId(message.id)}
              />
            </div>
          )
        })}
        {hasNewer && !loading && messages.length > 0 ? (
          <PageSentinel key={`newer-${messages[messages.length - 1]?.id ?? ''}`} root={scrollRoot} onReach={reachBottom} newer />
        ) : null}
        {attempt ? <OutgoingRow attempt={attempt} userId={currentUserId} names={names} onRetry={onRetry} /> : null}
      </div>
      {hasNewer ? (
        <button type="button" className="jump-latest" onClick={jumpToLatest}>
          {t('timeline.jumpLatest')}
        </button>
      ) : follow.pending > 0 ? (
        <button type="button" className="jump-latest" onClick={follow.jump}>
          {t('timeline.newerBelow', { count: follow.pending })}
        </button>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  )
}
