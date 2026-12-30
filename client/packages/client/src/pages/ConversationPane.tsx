import type { Message } from '@penfii/contracts'
import { bodyAsSent, moveOutbound, takeHandedOver, useHandedOver, draftArrived, draftWasRead, outboundDelivered, outboundRead, outboundTarget, rememberArrived, restoredText, useUnseenFailure, pendingDmTarget, typedOn } from '../modules/conversations/useOutboundMessage'
import { useReplaceQuestion } from '../modules/conversations/useReplaceQuestion'
import { forgetSentUploads, moveUploads } from '../modules/files/useFileUploads'
import { ResizeHandle } from '../shell/ResizeHandle'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router'
import { REPLY_FOCUS_STATE } from '../modules/conversations/messageHref'
import { api } from '../api'
import { useI18n } from '../i18n/I18nProvider'
import { queryKeys } from '../data/queryKeys'
import { applyCounts } from '../modules/attention/spaceCounts'
import { ChannelReadOnlyBar } from '../modules/spaces/ArchivedBanner'
import { canChangeChannel } from '../modules/spaces/capabilities'
import { channelReadOnlyBy } from '../modules/spaces/lifecycle'
import { useWorkspaceRole } from '../modules/spaces/useWorkspaceRole'
import { JoinPrefillNotice, type DmPrefill } from '../modules/spaces/JoinGuide'
import { queries } from '../data/queries'
import type { DisplayNames } from '../markdown/env'
import { isBlankMarkdown, markdownBytes } from '../modules/conversations/chatMarkdown'
import { usePaneWidth } from '../shell/usePaneWidth'
import { MAIN_MIN, THREAD_FIT_MIN } from '../shell/paneWidth'
import { useStacked } from '../shell/stackedNav'
import { useIsMobile } from '../design/useIsMobile'
import { useLeaveOverlay } from '../shell/overlayTrail'
import { Button } from '../design/ui'
import { shouldOfferJoin } from '../modules/spaces/joinPolicy'
import { ConversationUnavailable, ThreadUnavailable } from '../modules/conversations/ConversationUnavailable'
import { settleUnsent, useUnsent } from '../app/unsent'
import {
  Composer,
  ConversationLiveProvider,
  ThreadPanel,
  Timeline,
  useOutboundMessage,
  type ThreadHandle,
  type TimelineHandle,
} from '../modules/conversations'
import { useServerDraft } from '../modules/conversations/useServerDraft'
import { DraftNoticeBar } from '../modules/conversations/DraftNoticeBar'
import type { DraftNotice } from '../modules/conversations/draftController'
import { MentionSearchContext, useMentionSearch, type MentionScope } from '../modules/conversations/useMentionSearch'
import { TARGET_MESSAGE_PARAM, targetMessageOf, withoutTargetMessage } from '../modules/conversations/messageHref'
import { QueryError } from '../ui/QueryError'
import { noAnswer } from '../ui/lostAnswer'

export function ConversationPane({
  workspaceId,
  conversationId,
  threadRootId,
  currentUserId,
  names,
  showDmWarning,
  heading,
  threadBase,
  projectId,
  onGone,
}: {
  workspaceId: string
  conversationId: string
  threadRootId: string | null
  currentUserId: string
  names: DisplayNames
  showDmWarning: boolean
  heading: string
  threadBase: string
  /** The Project the conversation was opened from, for the way back when it cannot be opened. */
  projectId?: string
  /** The conversation's read was refused: the pane now says that it cannot be opened. */
  onGone?: () => void
}) {
  const { t } = useI18n()
  const location = useLocation()
  const navigate = useNavigate()
  // A link aimed at one message opens the history around it; the address keeps it, so a reload or Back returns there.
  const targetMessageId = targetMessageOf(location.search)
  const keepTarget = targetMessageId ? `?${TARGET_MESSAGE_PARAM}=${encodeURIComponent(targetMessageId)}` : ''
  // PFI-177: where the shell stacks (960px and less) the thread is an overlay over the conversation: the channel column behind it
  // is inert (no Tab, no assistive browsing, one active message box) and a scrim over it closes the thread like Esc does.
  const stacked = useStacked()
  const leaveThread = useLeaveOverlay()
  const overlaid = Boolean(threadRootId) && stacked
  // On a tablet the opened thread takes the focus into its message box; a phone keeps the keyboard down until the reader asks for it.
  const phone = useIsMobile()
  const tabletOverlay = overlaid && !phone
  const leaveTarget = () => {
    void navigate({ pathname: location.pathname, search: withoutTargetMessage(location.search), hash: location.hash }, { replace: true })
  }
  const frame = useRef<HTMLDivElement>(null)
  // The first message of the open thread is on screen in the conversation beside it (the panel offers the way to it when it is not).
  const [originInView, setOriginInView] = useState(true)
  // The thread was opened by "Reply in thread": the reply box takes the focus. Opened by a reply count, a link or an address, it does not.
  const focusReply = (location.state as Record<string, unknown> | null)?.[REPLY_FOCUS_STATE] === true
  // Where the focus goes back to when the thread closes: the control that opened it (PFI-160).
  const threadOpener = useRef<HTMLElement | null>(null)
  const openThreadId = useRef<string | null>(null)
  useLayoutEffect(() => {
    const before = openThreadId.current
    openThreadId.current = threadRootId
    if (threadRootId && before === null) {
      const active = document.activeElement
      threadOpener.current = active instanceof HTMLElement && active !== document.body && frame.current?.contains(active) ? active : null
    } else if (!threadRootId && before !== null) {
      const back = threadOpener.current
      threadOpener.current = null
      if (back?.isConnected) requestAnimationFrame(() => back.focus({ preventScroll: true }))
    }
  }, [threadRootId])
  // While the person sets the thread's width the conversation stays scrolled to its right end, so the handle stays under the
  // pointer (or in view, from the keyboard). Otherwise the sideways scroll is theirs and is left alone, so
  // only the width they asked for (not a later one from a window resize) moves the scroll.
  const widthAskedFor = useRef<number | null>(null)
  const threadPane = usePaneWidth('thread', {
    threadOpen: true,
    // A Ticket panel beside the conversation takes its own width, so the thread's room is what it leaves (320 of the work area stays in view).
    panel: new URLSearchParams(location.search).get('panel'),
    onTooNarrow: () => {
      if (threadRootId) void navigate(`${threadBase}${keepTarget}`)
    },
    onUserResize: (width) => {
      widthAskedFor.current = width
    },
  })
  useLayoutEffect(() => {
    if (widthAskedFor.current !== threadPane.width) return
    widthAskedFor.current = null
    scrollToEnd(frame.current)
  }, [threadPane.width])
  // A thread that opens is shown whole, its close button included.
  useLayoutEffect(() => {
    if (threadRootId) scrollToEnd(frame.current)
  }, [threadRootId])
  const queryClient = useQueryClient()
  const serverInfo = useQuery(queries.serverInfo())
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const channel = space.data?.channels.find((item) => item.conversationId === conversationId)
  const dm = space.data?.dms.find((item) => item.conversationId === conversationId)
  // A new direct message that failed to send before this conversation existed waits here now.
  const pendingPlace = dm ? pendingDmTarget(currentUserId, workspaceId, [currentUserId, ...dm.memberIds]) : null
  const pendingPhase = useOutboundMessage(pendingPlace ?? '').attempt?.phase
  useEffect(() => {
    // What is on its way is still the pending message's: it comes over once it failed.
    if (!pendingPlace || pendingPhase === 'sending') return
    const to = outboundTarget(currentUserId, workspaceId, conversationId, null)
    moveOutbound(pendingPlace, to)
    moveUploads(pendingPlace, to)
  }, [pendingPlace, pendingPhase, currentUserId, workspaceId, conversationId])
  const mentionScope: MentionScope | null = channel ? { kind: 'channel', channelId: channel.id } : dm ? { kind: 'dm', peers: dm.peers } : null
  const searchMentions = useMentionSearch(workspaceId, mentionScope, currentUserId)
  const mustJoin = channel ? shouldOfferJoin(channel) : false
  // A channel is read-only while its Project or Team is archived or it is archived itself (derived by the server; the first to lift is named).
  const channelProject = space.data?.projects.find((item) => item.id === channel?.projectId)
  const readOnlyBy = channelReadOnlyBy(channel, channelProject, space.data?.teams.find((item) => item.id === channel?.teamId))
  const readOnly = readOnlyBy !== null
  const workspaceRole = useWorkspaceRole(workspaceId)
  const readOnlyBar = channel && readOnlyBy
    ? <ChannelReadOnlyBar workspaceId={workspaceId} channel={{ id: channel.id, name: channel.name, archivedAt: channel.archivedAt, archivedBy: channel.archivedBy }} by={readOnlyBy} canChange={canChangeChannel(channel, workspaceRole, channelProject)} />
    : null
  const channelRole = channel?.role ?? null
  const [joinFailed, setJoinFailed] = useState<false | 'lost.done' | 'error.generic'>(false)
  async function join() {
    if (!channel) return
    setJoinFailed(false)
    try {
      await api.joinChannel(channel.id)
      await queryClient.invalidateQueries({ queryKey: queryKeys.space(workspaceId) })
    } catch (caught) {
      setJoinFailed(noAnswer(caught) ? 'lost.done' : 'error.generic')
    }
  }
  const joinBar = (
    <div className="join-bar">
      <p>{t('channel.joinPrompt')}</p>
      <Button type="button" onClick={() => void join()}>{t('channel.join')}</Button>
      {joinFailed ? <p className="form-error" role="alert">{t(joinFailed)}</p> : null}
    </div>
  )
  const [channelDoc, setChannelDoc] = useState('')
  const [threadDoc, setThreadDoc] = useState('')
  // M53: kept for the "cannot open" view should the person lose the conversation while typing.
  useUnsent(`conversation:${conversationId}`, 'message', channelDoc)
  useUnsent(`conversation:${conversationId}`, 'reply', threadDoc)
  const channelTarget = outboundTarget(currentUserId, workspaceId, conversationId, null)
  const threadTarget = outboundTarget(currentUserId, workspaceId, conversationId, threadRootId)
  const channelOutbound = useOutboundMessage(channelTarget)
  const threadOutbound = useOutboundMessage(threadTarget)
  const channelUnseen = useUnseenFailure(channelTarget, channelDoc, channelOutbound.attempt)
  const threadUnseen = useUnseenFailure(threadTarget, threadDoc, threadOutbound.attempt)
  const { confirmReplace, dialog: replaceDialog } = useReplaceQuestion()
  // What is on screen now, for an answer that arrives after the person has gone elsewhere.
  const shown = useRef({ channel: channelTarget, thread: threadTarget })
  shown.current = { channel: channelTarget, thread: threadTarget }
  // A thread come back to with a failed "comment on" reply keeps replying to the same message, so sending it again from
  // the box is that message and not another.
  const replyOfFailed = useRef<string | null>(null)
  replyOfFailed.current = threadOutbound.extras?.replyToId ?? null
  const timelineRef = useRef<TimelineHandle>(null)
  const threadRef = useRef<ThreadHandle>(null)
  const [commentOnId, setCommentOnId] = useState<string | null>(null)
  const [notFound, setNotFound] = useState(false)
  // The thread alone cannot be opened (its root is gone) while the conversation can.
  const [threadGone, setThreadGone] = useState(false)

  const [joinNotice, setJoinNotice] = useState<'inserted' | 'kept' | null>(null)
  useEffect(() => {
    setChannelDoc('')
    setNotFound(false)
    setJoinNotice(null)
  }, [conversationId])

  // Declared after the emptying above, which runs for the same new conversation.
  const handedOver = useHandedOver(outboundTarget(currentUserId, workspaceId, conversationId, null))
  useEffect(() => {
    if (handedOver === undefined) return
    const text = takeHandedOver(outboundTarget(currentUserId, workspaceId, conversationId, null))
    if (text) setChannelDoc((current) => (current.trim() === '' ? text : current))
  }, [handedOver, currentUserId, workspaceId, conversationId])

  // A DM opened from the access guide (PFI-124, PFI-171) brings a sentence for the composer, written for the person and never
  // sent by itself. It is put in once (the address's state is then cleared) and only when the box is empty; a notice above the
  // box says which happened, and the box takes the focus with the caret after the sentence.
  const joinState = location.state as DmPrefill | null
  const prefill = joinState?.prefill
  const joinNoticeFromState = joinState?.joinNotice
  const channelDocRef = useRef(channelDoc)
  channelDocRef.current = channelDoc
  useEffect(() => {
    if (!prefill && !joinNoticeFromState) return
    const empty = channelDocRef.current.trim() === ''
    if (prefill && empty) setChannelDoc(prefill)
    setJoinNotice(prefill && empty ? 'inserted' : 'kept')
    void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null })
  }, [prefill, joinNoticeFromState]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setThreadDoc('')
    setCommentOnId(replyOfFailed.current)
    setThreadGone(false)
  }, [threadTarget])

  // No draft is read for a channel nobody can write to (the server has none to give), nor before the Space says which it is.
  // Nor where the composer is a Join action: the server answers a draft request for a conversation the caller cannot write with 404.
  const draftsOpen = space.data !== undefined && !readOnly && !mustJoin && !notFound
  // Another tab changed a box's Draft in a way that was not simply taken (QA1-E2E-004).
  const [channelNotice, setChannelNotice] = useState<DraftNotice | null>(null)
  const [threadNotice, setThreadNotice] = useState<DraftNotice | null>(null)
  // Whose Draft each box has read: an arrival before that is remembered, so that the Draft does not undo it.
  const draftRead = useRef({ channel: '', thread: '' })
  const fillRestored = (which: 'channel' | 'thread', target: string) => {
    const text = restoredText(target)
    if (text !== null) (which === 'channel' ? setChannelDoc : setThreadDoc)((current) => (isBlankMarkdown(current) ? text : current))
  }
  const sendsOf = (which: 'channel' | 'thread', target: string) => ({
    // The box is set up anew: its Draft is read again.
    opened: () => { draftRead.current[which] = '' },
    arrived: (body: string) => draftArrived(target, body),
    read: () => {
      draftRead.current[which] = target
      draftWasRead(target)
      fillRestored(which, target)
    },
    unread: () => fillRestored(which, target),
  })
  const channelDraft = useServerDraft('CHANNEL_COMPOSE', draftsOpen ? conversationId : null, channelDoc, setChannelDoc, setChannelNotice, currentUserId, sendsOf('channel', channelTarget))
  const threadDraft = useServerDraft('THREAD_COMPOSE', draftsOpen && !threadGone ? (threadRootId ?? null) : null, threadDoc, setThreadDoc, setThreadNotice, currentUserId, sendsOf('thread', threadTarget))

  const maxBytes: number | null | undefined = serverInfo.data
    ? serverInfo.data.limits.messageBodyMaxBytes
    : undefined

  // The files of the last message that went out, for its composer to take out of the tray (whichever control sent it).
  const [channelSent, setChannelSent] = useState<{ ids: readonly string[] } | null>(null)
  const [threadSent, setThreadSent] = useState<{ ids: readonly string[] } | null>(null)

  /** The newest messages of the conversation or the thread, as the server has them now. */
  async function newest(which: 'channel' | 'thread'): Promise<Message[]> {
    return which === 'thread' && threadRootId
      ? (await api.listThread(threadRootId, { beforeSeq: Number.MAX_SAFE_INTEGER, limit: 100 })).messages
      : api.listMessages(conversationId, { limit: 50 })
  }

  async function send(which: 'channel' | 'thread', fileIds?: string[]): Promise<boolean> {
    const outbound = which === 'channel' ? channelOutbound : threadOutbound
    const text = which === 'channel' ? channelDoc : threadDoc
    const setText = which === 'channel' ? setChannelDoc : setThreadDoc
    const target = which === 'channel' ? channelTarget : threadTarget
    // "Send again" on the failed row brings no files of its own. It sends what the row shows (its text, files and reply
    // target) and nothing else: what the box holds by now is not that message.
    const again = fileIds === undefined
    if (again && outbound.attempt?.phase !== 'failed') return false
    const kept = again ? null : outbound.sameAsArrived(text)
    const extras = kept ?? {
      fileIds: fileIds ?? outbound.extras?.fileIds ?? [],
      replyToId: which === 'thread' ? (fileIds ? commentOnId : outbound.extras?.replyToId ?? null) : null,
    }
    if (outbound.attempt?.phase === 'sending') return false
    if (typeof maxBytes !== 'number') return false
    const textAtSend =
      outbound.attempt?.phase === 'failed' && (again || isBlankMarkdown(text)) ? outbound.attempt.text : text
    if (outbound.held) return false
    if (!again && textAtSend !== text) setText(textAtSend)
    // A box that holds something else keeps it, and its Draft.
    const fromBox = !again || bodyAsSent(text) === bodyAsSent(textAtSend)
    if ((isBlankMarkdown(textAtSend) && extras.fileIds.length === 0) || markdownBytes(textAtSend) > maxBytes) return false
    if (!again && (which === 'channel' ? channelUnseen : threadUnseen)(textAtSend)) {
      if (!(await confirmReplace(outbound.attempt?.text ?? ''))) return false
      // The person has gone elsewhere while being asked.
      if (shown.current[which] !== target) return false
    }
    // The Draft this text was typed in ends with the send itself on the server (FEA-094): the box is emptied only once the
    // answer is here, and a reload or a closed tab in between must not bring the sent text back.
    const draftSession = fromBox ? (which === 'channel' ? channelDraft : threadDraft)() : null
    const attached = async (fileIds: string[]) => {
      const latest = await newest(which)
      const mine = new Set(latest.flatMap((message) => (message.authorId === currentUserId ? (message.attachments ?? []).map((file) => file.fileId) : [])))
      return fileIds.filter((id) => mine.has(id))
    }
    const sending = outbound.submit(textAtSend, extras, async (idempotencyKey, fileIds) => {
      const message = await api.sendMessage(
        conversationId,
        {
          bodyMd: bodyAsSent(textAtSend),
          threadRootId: which === 'thread' ? threadRootId : null,
          replyToId: extras.replyToId,
          fileIds,
          ...(draftSession ? { expectedDraft: { generation: draftSession } } : {}),
        },
        idempotencyKey,
      )
      // Sent: no longer unsent, even when this box is gone and cannot empty itself.
      settleUnsent(`conversation:${conversationId}`, which === 'channel' ? 'message' : 'reply', textAtSend)
      forgetSentUploads(extras.fileIds)
      // The side list's line of this conversation (its last text, its place among the DMs), without reading the whole Space.
      applyCounts(queryClient, workspaceId, [conversationId])
      // The person has gone to another conversation or thread: its box, attachments and lists are not this message's.
      if (shown.current[which] !== target) return
      // Text typed ahead while the send was in flight stays; the sent part goes. At once (flushSync): a key typed before a
      // deferred render would come in with the whole old text in the box, and as a later update it would win over this one.
      if (fromBox) {
        flushSync(() => {
          setText((current) => typedOn(current, textAtSend))
        })
      }
      if (extras.fileIds.length > 0) (which === 'channel' ? setChannelSent : setThreadSent)({ ids: extras.fileIds })
      if (which === 'thread') {
        threadRef.current?.noteOwnSeq(message.streamSeq)
        threadRef.current?.upsert(message)
        if (threadRootId) timelineRef.current?.noteReply(threadRootId)
        // A reply target chosen for the next message stays when the row was sent again.
        setCommentOnId((current) => (again && current !== extras.replyToId ? current : null))
      } else {
        timelineRef.current?.noteOwnSeq(message.streamSeq)
        timelineRef.current?.upsert(message)
      }
    }, attached)
    // A composer takes what it offered out of its tray when the send succeeds; this one did not send those files.
    return kept ? sending.then(() => false) : sending
  }

  // A send whose answer was lost shows here as its message: its failed row, files and unchanged text go. The message
  // can also be on screen before the send is given up on, so a send that turns out failed is looked for again: the new
  // callback makes the lists tell what they show once more.
  const channelPhase = channelOutbound.attempt?.phase
  const threadPhase = threadOutbound.attempt?.phase
  const delivered = useCallback((messages: Message[]) => {
    for (const { target, text } of outboundDelivered(currentUserId, messages)) {
      const unchanged = (current: string) => (bodyAsSent(current) === bodyAsSent(text) ? '' : current)
      if (draftRead.current.channel !== target && draftRead.current.thread !== target) rememberArrived(target, text)
      if (target === channelTarget) setChannelDoc(unchanged)
      if (target === threadTarget) setThreadDoc(unchanged)
    }
  }, [currentUserId, channelTarget, threadTarget, channelPhase, threadPhase]) // eslint-disable-line react-hooks/exhaustive-deps

  // A file of a failed send turned out to be attached: the newest messages say at once whether the send arrived.
  const latest = useRef({ newest, delivered })
  latest.current = { newest, delivered }
  // An answer that comes back after the person has gone elsewhere is not applied: the box that would be emptied with the
  // row is not there, so the send stays unread and is read for again when they return.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  function readFor(which: 'channel' | 'thread', target: string) {
    const here = () => mounted.current && shown.current[which] === target
    void latest.current.newest(which).then((messages) => {
      if (!here()) return
      latest.current.delivered(messages)
      outboundRead(target)
    }, () => {
      if (here()) outboundRead(target)
    })
  }
  const channelReading = channelOutbound.reading
  useEffect(() => {
    if (channelReading) readFor('channel', channelTarget)
  }, [channelReading, channelTarget])
  const threadReading = threadOutbound.reading
  useEffect(() => {
    // Without an open thread its place is the conversation's own, which the effect above reads for.
    if (threadReading && threadRootId) readFor('thread', threadTarget)
  }, [threadReading, threadTarget]) // eslint-disable-line react-hooks/exhaustive-deps

  if (notFound) return <ConversationUnavailable workspaceId={workspaceId} projectId={projectId} conversationId={conversationId} forMessage={targetMessageId !== null} />

  return (
    <MentionSearchContext.Provider value={searchMentions ?? null}>
    <ConversationLiveProvider conversationId={conversationId}>
      <div
        ref={frame}
        className={threadRootId ? 'conversation' : 'conversation no-thread'}
        style={{ ['--thread-width' as string]: `${String(threadPane.width)}px`, ['--chat-main-min' as string]: threadPane.unset ? `min(${String(MAIN_MIN)}px, 100% - ${String(THREAD_FIT_MIN)}px)` : `${String(MAIN_MIN)}px` }}
      >
        {replaceDialog}
        <div className="column" inert={overlaid}>
          {/* QA1-E2E-005: the first stop in the conversation goes straight to writing (or to Join), past every message's
              own controls, which stay in the order for whoever wants them. Shown only while it has the focus. */}
          {readOnly ? null : (
            <button
              type="button"
              className="skip-link"
              onClick={(event) => {
                const column = event.currentTarget.parentElement
                column?.querySelector<HTMLElement>(mustJoin ? '.join-bar button' : '.composer textarea')?.focus()
              }}
            >
              {t(mustJoin ? 'conversation.skipToJoin' : 'conversation.skipToComposer')}
            </button>
          )}
          <Timeline
            ref={timelineRef}
            workspaceId={workspaceId}
            conversationId={conversationId}
            currentUserId={currentUserId}
            channelRole={channelRole}
            readOnly={readOnly}
            names={names}
            showDmWarning={showDmWarning}
            heading={heading}
            threadBase={threadBase}
            activeThreadId={threadRootId}
            attempt={channelOutbound.attempt}
            onRetry={() => void send('channel')}
            onMessages={delivered}
            onNotFound={() => { setNotFound(true); onGone?.() }}
            targetMessageId={targetMessageId}
            onLeaveTarget={leaveTarget}
            watchMessageId={threadRootId}
            onWatchedInView={setOriginInView}
          />
          {serverInfo.isError ? <QueryError query={serverInfo} message={t('error.generic')} compact /> : null}
          {readOnly || mustJoin ? null : <DraftNoticeBar notice={channelNotice} onDismiss={() => setChannelNotice(null)} />}
          {readOnly || mustJoin || !joinNotice ? null : <JoinPrefillNotice kind={joinNotice} onDismiss={() => setJoinNotice(null)} />}
          {readOnly ? readOnlyBar : mustJoin ? joinBar : (
            <Composer
              key={channelTarget}
              keepAs={channelTarget}
              value={channelDoc}
              onChange={setChannelDoc}
              workspaceId={workspaceId}
              onSend={(fileIds) => send('channel', fileIds)}
              sentFiles={channelSent}
              messageBodyMaxBytes={maxBytes}
              busy={channelOutbound.attempt?.phase === 'sending'}
              offline={channelOutbound.attempt?.offline === true}
              label={t('composer.placeholder')}
              placeholder={heading ? t('composer.placeholderIn', { name: heading }) : undefined}
              focusToken={threadRootId ? null : conversationId}
              searchMentions={searchMentions}
              names={names}
            />
          )}
        </div>
        {overlaid ? <div className="thread-scrim" aria-hidden="true" onClick={() => leaveThread(`${threadBase}${keepTarget}`)} /> : null}
        {threadRootId ? (
          <div
            className="column thread-column"
            onKeyDown={tabletOverlay ? (event) => {
              // PFI-177: over the channel, Esc in the reply box closes the thread when nothing would be lost (no text, no file, no
              // composition in progress) and nothing else took the key (a menu, a mention list). With text the key stays the box's.
              if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
              if (!(event.target instanceof Element) || !event.target.closest('.composer') || event.target.closest('[role="menu"], [role="listbox"], dialog')) return
              if (!isBlankMarkdown(threadDoc) || event.target.closest('.composer')?.querySelector('.upload-tray')) return
              event.preventDefault()
              leaveThread(`${threadBase}${keepTarget}`)
            } : undefined}
          >
            <ResizeHandle ends pane={threadPane} label={t('layout.resizeThread')} resetLabel={t('layout.resetWidth')} />
            {threadGone ? (
              <ThreadUnavailable conversationHref={threadBase} />
            ) : (
              <>
                <ThreadPanel
                  ref={threadRef}
                  workspaceId={workspaceId}
                  conversationId={conversationId}
                  rootId={threadRootId}
                  currentUserId={currentUserId}
                  channelRole={channelRole}
            readOnly={readOnly}
                  names={names}
                  conversationHref={`${threadBase}${keepTarget}`}
                  attempt={threadOutbound.attempt}
                  onRetry={() => void send('thread')}
                  onMessages={delivered}
                  onNotFound={() => setThreadGone(true)}
                  commentOnId={commentOnId}
                  onComment={setCommentOnId}
                  onClearComment={() => setCommentOnId(null)}
                  targetMessageId={targetMessageId}
                  place={channel ? `#${channel.name}` : dm ? heading : null}
                  originInView={originInView}
                  onShowOrigin={() => {
                    if (!timelineRef.current?.reveal(threadRootId)) void navigate({ pathname: location.pathname, search: `?${TARGET_MESSAGE_PARAM}=${encodeURIComponent(threadRootId)}` })
                  }}
                />
                {readOnly || mustJoin ? null : <DraftNoticeBar notice={threadNotice} onDismiss={() => setThreadNotice(null)} />}
                {readOnly ? readOnlyBar : mustJoin ? joinBar : (
                  <Composer
                    key={threadTarget}
                    keepAs={threadTarget}
                    value={threadDoc}
                    onChange={setThreadDoc}
                    workspaceId={workspaceId}
                    onSend={(fileIds) => send('thread', fileIds)}
                    sentFiles={threadSent}
                    messageBodyMaxBytes={maxBytes}
                    busy={threadOutbound.attempt?.phase === 'sending'}
                    offline={threadOutbound.attempt?.offline === true}
                    label={t('thread.compose')}
                    placeholder={t('thread.compose')}
                    sendLabel={t('thread.send')}
                    focusToken={focusReply || tabletOverlay ? threadRootId : null}
                    searchMentions={searchMentions}
                    names={names}
                    context="thread"
                  />
                )}
              </>
            )}
          </div>
        ) : null}
      </div>
    </ConversationLiveProvider>
    </MentionSearchContext.Provider>
  )
}

/** Scrolls a conversation that is wider than the work area to its right end (no-op when it fits). */
function scrollToEnd(element: HTMLElement | null) {
  if (element) element.scrollLeft = element.scrollWidth - element.clientWidth
}
