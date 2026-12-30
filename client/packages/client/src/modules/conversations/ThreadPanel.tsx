import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import type { Message } from '@penfii/contracts'
import { isApiError, isNotFound, newIdempotencyKey } from '@penfii/api-client'
import { Link } from 'react-router'
import { useLeaveOverlay } from '../../shell/overlayTrail'
import { readUntilAnswered } from '../../realtime/retryRead'
import { LoadFailed } from './LoadFailed'
import { api } from '../../api'
import { WatchButton } from '../attention/WatchButton'
import { dayLabel, formatStamp } from '../../format'
import { displayedMinute } from './group'
import { useIsMobile } from '../../design/useIsMobile'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { errorText } from '../../ui/errorText'
import { useConversationLive, useRegisteredMessage } from './live'
import { MessageBody } from './MessageBody'
import { MessageRow } from './MessageRow'
import { AuthorCard } from '../people/AuthorCard'
import { loadThreadPage, loadThreadPages, mergeMessages, openThread, presentMessage, refreshThreadWindow } from './messages'
import { PageSentinel } from './Timeline'
import { OutgoingRow } from './OutgoingRow'
import { MessageReference } from './ReplyQuote'
import {
  applyAutoReadSuccess,
  applyManualUnread,
  applyStaleRead,
  clearManualUnread,
  initialReadState,
  type ReadState,
} from './readState'
import { useAutoRead } from './useAutoRead'
import type { OutboundAttempt } from './useOutboundMessage'
import { continuesGroup } from './group'
import { FLASH_MS, centerMessage, focusRow, revealMessage, useFollowScroll, useKeepPlace, useShowOwnSend } from './scroll'
import { useChatDensity } from './chatPreferences'
import { useVisibleSeqs } from './useVisibleSeqs'
import { CloseIcon, ThreadIcon } from '../../design/icons'
import { IntegrationAvatar } from '../people/AuthorCard'
import { reactionCount } from './reactions'
import { PersonAvatar } from '../people/faces'
import { noAnswer } from '../../ui/lostAnswer'

export type ThreadHandle = {
  upsert: (message: Message) => void
  noteOwnSeq: (seq: number) => void
}

export function ThreadPanel({
  ref,
  workspaceId,
  conversationId,
  rootId,
  currentUserId,
  channelRole,
  readOnly = false,
  names,
  conversationHref,
  attempt,
  onRetry,
  onMessages,
  onNotFound,
  commentOnId,
  onComment,
  onClearComment,
  targetMessageId = null,
  place = null,
  originInView = true,
  onShowOrigin,
}: {
  ref?: Ref<ThreadHandle>
  workspaceId: string
  conversationId: string
  rootId: string
  currentUserId: string
  /** The person's role in the channel; a MANAGER may delete anyone's message. */
  channelRole?: string | null
  /** The channel is read-only (an archived Team): messages offer no action that writes. */
  readOnly?: boolean
  names: DisplayNames
  conversationHref?: string
  attempt: OutboundAttempt | null
  onRetry: () => void
  /** Told what is on screen, each time it changes. */
  onMessages?: (messages: Message[]) => void
  onNotFound: () => void
  commentOnId: string | null
  onComment: (messageId: string) => void
  onClearComment: () => void
  /** A message to open in place; used when it is one of this thread's replies. */
  targetMessageId?: string | null
  /** Where the thread is: `#channel`, or the people of a DM. */
  place?: string | null
  /** The thread's first message is on screen in the conversation beside it: the way to it is not offered then. */
  originInView?: boolean
  /** Bring the first message into view in the conversation (and mark it for a moment); the thread stays open. */
  onShowOrigin?: () => void
}) {
  const { locale, t } = useI18n()
  const leave = useLeaveOverlay()
  const closeTo = conversationHref ?? `/w/${workspaceId}/c/${conversationId}`
  const live = useConversationLive()
  const publishRef = useRef(live.publish)
  publishRef.current = live.publish
  const onNotFoundRef = useRef(onNotFound)
  onNotFoundRef.current = onNotFound
  const rootMessage = useRegisteredMessage(rootId)
  const [messages, setMessages] = useState<Message[]>([])
  useEffect(() => { onMessages?.(messages) }, [messages, onMessages])
  const [read, setRead] = useState<ReadState | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [attemptNo, setAttemptNo] = useState(0)
  /** The person pressed retry: what follows takes the keyboard, the replies or the button again. */
  const pressedRetry = useRef(false)
  /** The re-read that follows a change. A newer one reads everything the older one would have, so it takes its place. */
  const reread = useRef(new AbortController())
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [ownSeqs, setOwnSeqs] = useState<number[]>([])
  const snapshotEpoch = useRef(0)
  const visible = useVisibleSeqs()
  const follow = useFollowScroll(scrollRoot, messages.length, rootId)
  const followRef = useRef(follow)
  followRef.current = follow
  useShowOwnSend(follow, rootId, attempt?.phase)
  useKeepPlace(scrollRoot, useChatDensity()[0])
  // The one reply the Tab key stops at (PFI-159): the one that last had the focus, else the newest.
  const [rovingId, setRovingId] = useState<string | null>(null)
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  // Opened at a reply: only the replies around it are loaded, and more are read as the reader scrolls.
  const [targetId, setTargetId] = useState<string | null>(null)
  const [hasOlder, setHasOlder] = useState(false)
  const [hasNewer, setHasNewer] = useState(false)
  const windowRef = useRef({ windowed: false, hasNewer: false })
  windowRef.current = { windowed: targetId != null, hasNewer }
  const revealPending = useRef<string | null>(null)
  const pageRequested = useRef<string | null>(null)

  useLayoutEffect(() => {
    const id = revealPending.current
    if (!id || !scrollRoot) return
    if (centerMessage(scrollRoot, id)) {
      revealPending.current = null
      followRef.current.settle()
      focusRow(scrollRoot, id)
    }
  }, [messages, scrollRoot])

  /** Reads the rest of an opened thread up to its latest reply (after one's own reply, which belongs at the end). */
  const catchUp = useCallback(() => {
    const requestEpoch = ++snapshotEpoch.current
    void refreshThreadWindow(rootId, messagesRef.current, true)
      .then((page) => {
        if (requestEpoch !== snapshotEpoch.current) return
        setMessages((current) => mergeMessages(current, page))
        setHasNewer(false)
      })
      .catch((caught: unknown) => {
        if (isNotFound(caught)) onNotFoundRef.current()
      })
  }, [rootId])

  const upsert = useCallback((message: Message) => {
    snapshotEpoch.current += 1
    setMessages((current) => mergeMessages(current, [presentMessage(message)]))
    if (windowRef.current.hasNewer && !messagesRef.current.some((item) => item.id === message.id)) catchUp()
  }, [catchUp])
  const noteOwnSeq = useCallback((seq: number) => {
    follow.pin()
    setOwnSeqs((current) => (current.includes(seq) ? current : [...current, seq]))
  }, [follow])
  useImperativeHandle(ref, () => ({ upsert, noteOwnSeq }), [noteOwnSeq, upsert])

  useEffect(() => {
    publishRef.current(messages)
    if (rootMessage) publishRef.current([rootMessage])
  }, [messages, rootMessage])

  useEffect(() => {
    let cancelled = false
    const abort = new AbortController()
    const requestEpoch = ++snapshotEpoch.current
    setLoading(true)
    setLoadFailed(false)
    setTargetId(null)
    setHasOlder(false)
    setHasNewer(false)
    revealPending.current = null
    pageRequested.current = null
    void readUntilAnswered(
      () => Promise.all([openThread(conversationId, rootId, targetMessageId), api.getThreadRead(rootId).catch(() => null)]),
      abort.signal,
      () => {
        setLoadFailed(true)
        setLoading(false)
      },
    )
      .then(([page, cursor]) => {
        if (cancelled) return
        if (requestEpoch === snapshotEpoch.current) setMessages(page.messages)
        setTargetId(page.targetId)
        setHasOlder(page.hasOlder)
        setHasNewer(page.hasNewer)
        windowRef.current = { windowed: page.targetId != null, hasNewer: page.hasNewer }
        revealPending.current = page.targetId
        setRead(initialReadState({
          generation: cursor?.generation ?? page.generation,
          readThroughSeq: cursor?.readThroughSeq ?? 0,
          manualUnreadFromSeq: cursor?.manualUnreadFromSeq,
        }))
        setLoadFailed(false)
        setLoading(false)
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        if (isNotFound(caught)) onNotFoundRef.current()
        else setLoadFailed(true)
        setLoading(false)
      })
    return () => {
      cancelled = true
      abort.abort()
      reread.current.abort()
    }
  }, [attemptNo, conversationId, rootId, targetMessageId])

  // After the person's own retry the focus goes to the replies, once they are there.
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
    setAttemptNo((count) => count + 1)
  }

  // A thread opened at a reply re-reads what is loaded (and, once caught up, what follows); otherwise the thread from its root.
  const reloadThread = useCallback(async (): Promise<{ generation: number | null; messages: Message[] }> => {
    if (!windowRef.current.windowed) return loadThreadPages(rootId)
    const messages = await refreshThreadWindow(rootId, messagesRef.current, !windowRef.current.hasNewer)
    return { generation: null, messages }
  }, [rootId])

  async function loadPage(direction: 'before' | 'after') {
    const edge = direction === 'before'
      ? messages.find((message) => message.id !== rootId)
      : messages[messages.length - 1]
    if (!edge) return
    const key = `${direction}:${edge.id}`
    if (pageRequested.current === key) return
    pageRequested.current = key
    if (direction === 'before') follow.holdScroll()
    else follow.holdPosition()
    try {
      const page = await loadThreadPage(rootId, direction, edge.streamSeq)
      if (page.messages.length === 0) follow.releaseHold()
      setMessages((current) => mergeMessages(current, page.messages))
      if (direction === 'before') setHasOlder(page.more)
      else setHasNewer(page.more)
    } catch (caught) {
      pageRequested.current = null
      follow.releaseHold()
      if (isNotFound(caught)) onNotFoundRef.current()
      else setError(errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    }
  }
  const loadPageRef = useRef(loadPage)
  loadPageRef.current = loadPage
  const reachOlder = useCallback(() => void loadPageRef.current('before'), [])
  const reachNewer = useCallback(() => void loadPageRef.current('after'), [])

  const rereadThread = useCallback((apply: (page: { generation: number | null; messages: Message[] }) => void) => {
    reread.current.abort()
    const abort = new AbortController()
    reread.current = abort
    let requestEpoch = 0
    void readUntilAnswered(() => {
      requestEpoch = ++snapshotEpoch.current
      return reloadThread()
    }, abort.signal)
      .then((page) => {
        if (abort.signal.aborted || requestEpoch !== snapshotEpoch.current) return
        apply(page)
      })
      .catch((caught: unknown) => {
        if (!abort.signal.aborted && isNotFound(caught)) onNotFoundRef.current()
      })
  }, [reloadThread])

  const seenChange = useRef(0)
  useEffect(() => {
    if (live.changeCount === seenChange.current) return
    seenChange.current = live.changeCount
    rereadThread((page) => {
        setMessages((current) => mergeMessages(current, page.messages))
        if (page.generation != null) {
          setRead((current) => (current && current.generation == null ? { ...current, generation: page.generation } : current))
        }
    })
  }, [live.changeCount, rereadThread])

  const seenResync = useRef(0)
  useEffect(() => {
    if (live.resyncCount === seenResync.current) return
    seenResync.current = live.resyncCount
    if (live.resyncCount === 0) return
    rereadThread((page) => setMessages((current) => mergeMessages(current, page.messages)))
  }, [live.resyncCount, rereadThread])

  const postRead = useCallback(
    (body: Parameters<typeof api.markThreadRead>[1], key: string) => api.markThreadRead(rootId, body, key),
    [rootId],
  )
  const refreshGeneration = useCallback(async () => {
    try {
      const cursor = await api.getThreadRead(rootId)
      return cursor.generation
    } catch (caught) {
      if (isNotFound(caught)) onNotFoundRef.current()
      return null
    }
  }, [rootId])

  const { bumpEpoch } = useAutoRead({
    active: read != null && read.generation != null,
    generation: read?.generation ?? null,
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
    },
    onStale: (nextGeneration) => setRead((current) => (current ? applyStaleRead(current, nextGeneration) : current)),
  })

  function markUnread(fromSeq: number) {
    bumpEpoch()
    setRead((current) => (current ? applyManualUnread(current, fromSeq) : current))
    void api.markThreadUnread(rootId, { fromSeq }, newIdempotencyKey()).catch((caught: unknown) => {
      if (isNotFound(caught)) {
        setRead((current) => (current ? clearManualUnread(current) : current))
        onNotFound()
      } else if (isApiError(caught)) setError(noAnswer(caught) ? t('lost.done') : errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    })
  }

  const origin = messages.find((message) => message.id === rootId) ?? rootMessage
  const comments = messages.filter((message) => message.threadRootId === rootId)
  const commentCount = comments.filter((message) => !message.deleted).length
  const referenceCounts = new Map<string, number>()
  for (const message of comments) {
    if (message.deleted || !message.replyToId) continue
    referenceCounts.set(message.replyToId, (referenceCounts.get(message.replyToId) ?? 0) + 1)
  }
  const commentTarget = commentOnId ? messages.find((message) => message.id === commentOnId) ?? null : null

  function focusMessages(ids: string[]) {
    if (!scrollRoot || ids.length === 0) return
    const [first, ...rest] = ids
    if (first) revealMessage(scrollRoot, first)
    for (const id of rest) {
      const node = scrollRoot.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
      if (!(node instanceof HTMLElement)) continue
      node.classList.add('flash')
      window.setTimeout(() => node.classList.remove('flash'), FLASH_MS)
    }
  }
  let previousDay = ''
  const unread = read?.manualUnread ?? false
  const originName = origin
    ? names[origin.authorId] || origin.authorDisplayName || origin.authorId
    : ''

  // A link into a thread whose first message was deleted opens the thread and marks the place of the "Deleted message" (19-F).
  const originDeleted = Boolean(origin?.deleted)
  const markedDeletedOrigin = useRef<string | null>(null)
  useEffect(() => {
    if (loading || !originDeleted || !targetMessageId || !scrollRoot) return
    const key = `${rootId}:${targetMessageId}`
    if (markedDeletedOrigin.current === key) return
    markedDeletedOrigin.current = key
    revealMessage(scrollRoot, rootId)
  }, [loading, originDeleted, rootId, scrollRoot, targetMessageId])
  // Escape with the focus nowhere (the reader clicked text that takes no focus) closes the thread too; with it somewhere,
  // the panel's own handler (below) decides, so a menu, dialog or text box elsewhere keeps its Escape.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if (document.activeElement && document.activeElement !== document.body) return
      if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return
      event.preventDefault()
      leave(closeTo)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [leave, closeTo])
  const phone = useIsMobile()
  const rowStop = rovingId !== null && comments.some((message) => message.id === rovingId) ? rovingId : comments[comments.length - 1]?.id
  const originReactions = (origin?.reactions ?? []).filter((reaction) => reactionCount(reaction) > 0)

  return (
    <section
      className="transcript thread-panel"
      onKeyDown={(event) => {
        // Escape closes the thread, unless something inside has just used it: a menu, a dialog, a text box (a reply being written is not dropped by a stray key).
        if (event.key !== 'Escape' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.target instanceof Element && event.target.closest('dialog, [role="menu"], [role="dialog"], textarea, input, select, [contenteditable="true"]')) return
        event.preventDefault()
        leave(closeTo)
      }}
    >
      <header className="transcript-head">
        <div className="head-cluster">
          <div className="thread-heading">
            {/* On a phone the bar above already is this screen's heading. */}
            {phone ? null : <h2>{t('thread.title')}</h2>}
            {place ? <p className="thread-place" title={place}>{place}</p> : null}
          </div>
          {unread ? <span className="unread-flag">{t('conversation.unread')}</span> : null}
        </div>
        <WatchButton kind="THREAD" targetId={rootId} />
        <Link
          className="icon-button thread-close"
          to={closeTo}
          onClick={(event) => {
            // On a phone this steps back out of the thread instead of adding the channel after it (see overlayTrail).
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            leave(closeTo)
          }}
          aria-label={t('thread.close')} title={t('thread.close')}><CloseIcon /></Link>
      </header>
      <div className="scroller" ref={setScrollRoot}>
        {origin ? (
          <article className="comment-origin" data-message-id={origin.id} aria-label={origin.deleted ? t('message.deleted') : t('message.rowLabel', { name: originName, time: formatStamp(origin.createdAt, locale) })}>
            {origin.deleted ? (
              // The first message was deleted: the thread and its replies stay, and so does the box for a new reply (decision D-6).
              <p className="deleted" data-message-state="deleted">{t('message.deleted')}</p>
            ) : (
              <div className="comment-origin-row">
                {origin.authorKind === 'INTEGRATION' ? <IntegrationAvatar /> : <PersonAvatar userId={origin.authorId} name={originName} />}
                <div className="comment-origin-main">
                  <header className="message-meta">
                    <AuthorCard workspaceId={workspaceId} userId={origin.authorId} name={originName} authorKind={origin.authorKind} />
                    <span aria-hidden="true">·</span>
                    <time dateTime={origin.createdAt} title={formatStamp(origin.createdAt, locale)}>
                      {displayedMinute(origin.createdAt, locale) ?? origin.createdAt}
                    </time>
                  </header>
                  <MessageBody message={origin} names={names} />
                  {originReactions.length > 0 ? (
                    <div className="reaction-pills" aria-label={t('reactions.toggle')}>
                      {originReactions.map((reaction) => <span key={reaction.emoji} className="reaction-chip">{reaction.emoji} {reactionCount(reaction)}</span>)}
                    </div>
                  ) : null}
                </div>
              </div>
            )}
            {!originInView && onShowOrigin ? (
              <button type="button" className="origin-link" onClick={onShowOrigin}>{t('thread.showOrigin')}</button>
            ) : null}
          </article>
        ) : null}
        {commentCount > 0 || comments.length > 0 ? (
          <div className="reply-divider" role="separator" aria-label={t('message.replies', { count: commentCount })}>
            <span>{t('message.replies', { count: commentCount })}</span>
          </div>
        ) : null}
        {loading ? <p>{t('loading')}</p> : null}
        {loadFailed && !loading ? <LoadFailed refocus={pressedRetry.current} onRetry={retryLoad} /> : null}
        {!loading && !loadFailed && !error && comments.length === 0 ? (
          <div className="thread-empty">
            <ThreadIcon />
            <p className="thread-empty-title">{t('thread.empty.title')}</p>
            <p className="hint">{t('thread.empty.hint')}</p>
          </div>
        ) : null}
        {hasOlder && !loading ? <PageSentinel key={`older-${comments[0]?.id ?? ''}`} root={scrollRoot} onReach={reachOlder} /> : null}
        {comments.map((message, index) => {
          const day = dayLabel(message.createdAt, locale)
          const separator = index > 0 && Boolean(day) && day !== previousDay
          if (day) previousDay = day
          const previous = index > 0 ? comments[index - 1] : undefined
          const grouped = !separator && continuesGroup(previous, message)
          const referenced = message.replyToId
            ? messages.find((item) => item.id === message.replyToId) ?? null
            : undefined
          const replies = comments.filter((item) => !item.deleted && item.replyToId === message.id).map((item) => item.id)
          return (
            <div key={message.id}>
              {separator ? <div className="day-sep"><span>{day}</span></div> : null}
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
                referenced={referenced}
                commentCount={referenceCounts.get(message.id) ?? 0}
                onShowComments={replies.length > 0 ? () => focusMessages(replies) : undefined}
                onOpenReference={(messageId) => focusMessages([messageId])}
                onComment={() => onComment(message.id)}
                commentActive={commentOnId === message.id}
                targeted={message.id === targetId}
                tabbable={message.id === rowStop}
                onFocusRow={() => setRovingId(message.id)}
              />
            </div>
          )
        })}
        {hasNewer && !loading ? <PageSentinel key={`newer-${comments[comments.length - 1]?.id ?? ''}`} root={scrollRoot} onReach={reachNewer} newer /> : null}
        {attempt ? <OutgoingRow attempt={attempt} userId={currentUserId} names={names} onRetry={onRetry} /> : null}
      </div>
      {follow.pending > 0 ? (
        <button type="button" className="jump-latest" onClick={follow.jump}>
          {t('thread.newReplies', { count: follow.pending })}
        </button>
      ) : null}
      {commentOnId ? (
        <div className="comment-target">
          <div className="comment-target-head">
            <span>{t('thread.commenting')}</span>
            <button type="button" onClick={onClearComment}>{t('thread.clearComment')}</button>
          </div>
          <MessageReference
            name={commentTarget ? names[commentTarget.authorId] || commentTarget.authorDisplayName || commentTarget.authorId : ''}
            message={commentTarget}
            onOpen={commentTarget ? () => focusMessages([commentTarget.id]) : undefined}
          />
        </div>
      ) : null}
      {error ? <p className="form-error">{error}</p> : null}
    </section>
  )
}
