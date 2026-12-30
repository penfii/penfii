import { memo, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react'
import { flushSync } from 'react-dom'
import type { Message } from '@penfii/contracts'
import { Link, useParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { MessageHistory, useMessageHistory } from './MessageHistory'
import { MessageEditBox } from './MessageEditBox'
import { useMessageEdit } from './useMessageEdit'
import { useRowError } from './useRowError'
import { isNotFound, newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { useTargetMark } from './useTargetMark'
import { canDeleteMessage } from '../spaces/capabilities'
import { formatDate, formatMessageTime, formatStamp } from '../../format'
import { displayedMinute } from './group'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { copyableMarkdown } from './chatMarkdown'
import { useMentionNameOf } from '../../markdown/env'
import { useReferenceText } from '../../markdown/useReferenceText'
import { useConfirm } from '../../design/ui'
import { AuthorCard, IntegrationAvatar } from '../people/AuthorCard'
import { CopyIcon, HistoryIcon, LinkIcon, MoreIcon, PencilIcon, PlusIcon, ThreadIcon, TrashIcon, UnreadIcon } from '../../design/icons'
import { MessageBody } from './MessageBody'
import { useTicketFromMessage } from './useTicketFromMessage'
import { MessageReference } from './ReplyQuote'
import { ReactionBar, ReactionPills } from './MessageReactions'
import { useMessageReactions } from './useMessageReactions'
import { useShown } from './useShown'
import { useIsMobile } from '../../design/useIsMobile'
import { useLongPress } from '../../design/useLongPress'
import { queryKeys } from '../../data/queryKeys'
import { useClipboardCopy, writeClipboard } from '../../ui/clipboard'
import { notify } from '../../design/notices'
import { messageHref } from './messageHref'
import { MessageActionBar } from './MessageActionBar'
import { MessageActionSheet } from './MessageActionSheet'
import { siblingRow, type MenuEntry } from './messageActions'
import { useActionMenu } from './useActionMenu'
import { MessageLinkDialog } from './MessageLinkDialog'
import { useChatDensity } from './chatPreferences'
import { PersonAvatar } from '../people/faces'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * One message of a list, drawn again only when what it shows changed (a long thread beside a long channel is hundreds of rows,
 * and one reply sent renders both lists more than once). The lists make their callbacks anew each time, so the row is given
 * ones that stay the same and call the latest.
 */
export function MessageRow(props: ComponentProps<typeof RowView>) {
  const latest = useRef(props)
  latest.current = props
  const calls = useMemo(
    () => ({
      onVisible: (seq: number, shown: boolean) => latest.current.onVisible(seq, shown),
      onMessage: (message: Message) => latest.current.onMessage(message),
      onNotFound: () => latest.current.onNotFound(),
      onManualUnread: (fromSeq: number) => latest.current.onManualUnread(fromSeq),
      onReply: () => latest.current.onReply?.(),
      onShowComments: () => latest.current.onShowComments?.(),
      onOpenReference: (messageId: string) => latest.current.onOpenReference?.(messageId),
      onComment: () => latest.current.onComment?.(),
      onFocusRow: () => latest.current.onFocusRow?.(),
    }),
    [],
  )
  // A callback that was not given stays not given: the row offers its action by it.
  return (
    <Row
      {...props}
      {...calls}
      onReply={props.onReply && calls.onReply}
      onShowComments={props.onShowComments && calls.onShowComments}
      onOpenReference={props.onOpenReference && calls.onOpenReference}
      onComment={props.onComment && calls.onComment}
      onFocusRow={props.onFocusRow && calls.onFocusRow}
    />
  )
}

function RowView({
  message,
  currentUserId,
  channelRole,
  names,
  scrollRoot,
  onVisible,
  onMessage,
  onNotFound,
  onManualUnread,
  threadHref,
  threadActive = false,
  targeted = false,
  onReply,
  replyActive,
  referenced,
  commentCount = 0,
  onShowComments,
  onOpenReference,
  onComment,
  commentActive,
  compact = false,
  readOnly = false,
  tabbable = true,
  onFocusRow,
}: {
  message: Message
  currentUserId: string
  channelRole?: string | null
  names: DisplayNames
  scrollRoot: HTMLElement | null
  onVisible: (seq: number, shown: boolean) => void
  onMessage: (message: Message) => void
  onNotFound: () => void
  onManualUnread: (fromSeq: number) => void
  threadHref?: string
  threadActive?: boolean
  /** The message a link opened: marked until the reader leaves it. */
  targeted?: boolean
  onReply?: () => void
  replyActive?: boolean
  referenced?: Message | null
  commentCount?: number
  onShowComments?: () => void
  onOpenReference?: (messageId: string) => void
  onComment?: () => void
  commentActive?: boolean
  /** A message that continues the previous one (same author, same minute): it has no header. Not the chat density setting. */
  compact?: boolean
  /** The channel is read-only (its Team is archived): the actions that write (react, reply, comment, edit, delete) are not offered. */
  readOnly?: boolean
  /** The one row of its list the Tab key stops at; the arrow keys move between rows (roving tabindex, PFI-159). */
  tabbable?: boolean
  /** Focus came into this row: the list makes it the row the Tab key stops at. */
  onFocusRow?: () => void
}) {
  const { locale, t } = useI18n()
  const nameOf = useMentionNameOf(names)
  const referenceUrl = useReferenceText('url')
  const ref = useShown(scrollRoot, message.streamSeq, onVisible)
  const mark = useTargetMark(ref, targeted)
  const { error, setError, writeError } = useRowError(readOnly)
  const { history, showHistory } = useMessageHistory(message.id, { setError, writeError, onNotFound })
  const { busyEmoji, toggleReaction } = useMessageReactions(message, currentUserId, { onMessage, setError, writeError, onNotFound })
  const reactionBar = (after?: (byKeyboard: boolean) => void) => (
    <ReactionBar message={message} currentUserId={currentUserId} busyEmoji={busyEmoji} onToggle={(emoji) => void toggleReaction(emoji)} after={after} />
  )
  const { confirm, dialog: confirmDialog } = useConfirm()
  const moreButton = useRef<HTMLButtonElement>(null)
  // On a phone a long press opens the message's actions as a bottom sheet (the hover toolbar needs a mouse).
  const [sheet, setSheet] = useState(false)
  const mobile = useIsMobile()
  const menu = useActionMenu()
  const { setMore, toggleRef } = menu
  const closeMenu = () => { setMore(false); setSheet(false) }
  const { workspaceId = '', conversationId = '' } = useParams()
  const ticket = useTicketFromMessage(message, names, currentUserId)
  const queryClient = useQueryClient()
  const [laterNote, setLaterNote] = useState('')
  async function saveForLater(messageId: string) {
    try {
      await api.addLater(workspaceId, messageId, null, 'MESSAGE')
      await queryClient.invalidateQueries({ queryKey: queryKeys.all.later })
      setLaterNote(t('saved.later.addedMessage'))
      window.setTimeout(() => setLaterNote(''), 2500)
    } catch (caught) {
      setLaterNote(t(noAnswer(caught) ? 'lost.done' : 'error.generic'))
    }
  }
  const clipboard = useClipboardCopy()
  const mine = message.authorId === currentUserId
  const editable = mine && !message.deleted && Boolean(message.bodyMd)
  const edit = useMessageEdit(message, currentUserId, { element: ref, actionsButton: () => moreButton.current ?? toggleRef.current, confirm, onMessage, onNotFound, setError, writeError })
  const { editing } = edit
  // While the message is being edited there is no way into its actions, as on a wide screen: deleting it would leave the box behind (PFI-299).
  const press = useLongPress(() => setSheet(true), mobile && !editing)

  async function remove() {
    if (!(await confirm({ title: t('message.delete'), body: t(message.attachments?.length ? 'message.deleteFilesConfirm' : 'message.deleteConfirm'), confirmLabel: t('message.delete') }))) return
    setError(null)
    try {
      await api.deleteMessage(message.id, newIdempotencyKey())
      onMessage({ ...message, deleted: true, bodyMd: null })
      // The row's buttons go with its text: a focus they held stays on the row.
      requestAnimationFrame(() => { if (document.activeElement === document.body) ref.current?.focus({ preventScroll: true }) })
    } catch (caught) {
      if (isNotFound(caught)) onNotFound()
      else setError(noAnswer(caught) ? t('lost.done') : writeError(caught))
    }
  }

  async function copyText() {
    const text = message.bodyMd ? await copyableMarkdown(message.bodyMd, nameOf, referenceUrl, t('mention.unknown')) : ''
    closeMenu()
    if (!(await clipboard.copy(text))) setError(t('message.copyFailed'))
  }

  // Earlier versions are readable by their author only (the server answers anyone else "not found",
  // which would blank the whole timeline), so only the author gets a link; others see that it was edited.
  const editedLink = message.editedAt && !message.deleted ? (
    mine ? (
      <button type="button" className="edited-link" onClick={() => void showHistory()}>{t('message.editedHistory')}</button>
    ) : (
      <span className="edited-link">{t('message.edited')}</span>
    )
  ) : null

  // ---- the message link (PFI-158) ----
  const [linkShown, setLinkShown] = useState<string | null>(null)
  /** Back on the button that opened the menu, once the menu is gone (a copy, a dialog that closed). */
  function focusActions() {
    requestAnimationFrame(() => {
      const element = moreButton.current ?? toggleRef.current
      if (element?.isConnected) element.focus({ preventScroll: true })
    })
  }
  async function copyLink() {
    const link = new URL(messageHref(workspaceId, { conversationId, messageId: message.id, threadRootId: message.threadRootId }), window.location.origin).toString()
    closeMenu()
    if (await writeClipboard(link)) {
      notify({ kind: 'success', message: t('message.linkCopied') })
      focusActions()
    } else {
      setLinkShown(link)
    }
  }

  // ---- what the bar and the menu offer (PFI-159) ----
  /** A message of the main list opens its thread; a reply inside a thread has no thread of its own. */
  const canReplyInThread = Boolean(threadHref) && !readOnly
  const entries: MenuEntry[] = []
  if (conversationId) entries.push({ kind: 'item', id: 'link', label: t('message.copyLink'), icon: <LinkIcon />, run: () => void copyLink() })
  entries.push({ kind: 'item', id: 'copy', label: t('message.copy'), icon: <CopyIcon />, run: () => void copyText() })
  if (ticket.offered) entries.push({ kind: 'item', id: 'ticket', label: t('message.makeTicket'), icon: <PlusIcon />, run: () => { void ticket.make(closeMenu) } })
  entries.push({ kind: 'item', id: 'unread', label: t('message.markUnread'), icon: <UnreadIcon />, run: () => { closeMenu(); onManualUnread(message.streamSeq) } })
  if (onComment && !readOnly) entries.push({ kind: 'item', id: 'reply-here', label: t('message.replyHere'), icon: <ThreadIcon />, pressed: commentActive ?? false, run: () => { closeMenu(); onComment() } })
  if (onReply && !readOnly) entries.push({ kind: 'item', id: 'reply', label: t('message.threadReply'), icon: <ThreadIcon />, pressed: replyActive ?? false, run: () => { closeMenu(); onReply() } })
  if (mine && !readOnly) entries.push({ kind: 'item', id: 'edit', label: t('message.edit'), icon: <PencilIcon />, run: () => {
    // The phone's sheet holds the page inert and gives the focus back to its opener as it goes, so it has to be gone before
    // the edit box takes the focus. At once, so that the tap still opens the keyboard.
    flushSync(closeMenu)
    edit.start('actions')
  } })
  if (mine) entries.push({ kind: 'item', id: 'history', label: t('message.history'), icon: <HistoryIcon />, run: () => { closeMenu(); void showHistory() } })
  if (!readOnly && canDeleteMessage(message, currentUserId, channelRole)) {
    entries.push({ kind: 'separator', id: 'before-delete' })
    entries.push({ kind: 'item', id: 'delete', label: t('message.delete'), icon: <TrashIcon />, danger: true, run: () => { closeMenu(); void remove() } })
  }

  // ---- the row ----
  const grouped = compact
  const density = useChatDensity()[0]
  const authorName = names[message.authorId] || message.authorDisplayName || message.authorId
  const clock = displayedMinute(message.createdAt, locale) ?? message.createdAt
  const rowTabbable = tabbable && !mobile
  function onRowKeyDown(event: KeyboardEvent<HTMLElement>) {
    // Only for the row itself: a key typed in the edit box, a menu or a button is theirs.
    if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const next = siblingRow(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1)
      if (!next) return
      event.preventDefault()
      next.focus()
    } else if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
      if (message.deleted || editing) return
      event.preventDefault()
      if (mobile) setSheet(true)
      else setMore(true)
    }
  }
  const sheetLater = () => { closeMenu(); void saveForLater(message.id) }
  const referenceNode = message.replyToId ? (
    <MessageReference
      name={referenced ? names[referenced.authorId] || referenced.authorDisplayName || referenced.authorId : ''}
      message={referenced ?? null}
      onOpen={referenced && onOpenReference ? () => onOpenReference(referenced.id) : undefined}
    />
  ) : null
  const headerNode = grouped ? null : (
    <header className="message-meta">
      <AuthorCard workspaceId={workspaceId} userId={message.authorId} name={authorName} authorKind={message.authorKind} />
      {density === 'compact' ? null : (
        <>
          <span aria-hidden="true">·</span>
          <time dateTime={message.createdAt} title={formatStamp(message.createdAt, locale)}>
            {clock}
          </time>
          {editedLink}
        </>
      )}
    </header>
  )
  const textNode = editing ? null : <div className="message-text"><MessageBody message={message} names={names} /></div>

  return (
    <article
      ref={ref}
      className={[compact ? 'message compact' : 'message group-start', threadActive ? 'thread-active' : '', mark.marked ? 'message-target' : ''].filter(Boolean).join(' ')}
      aria-current={targeted ? 'location' : undefined}
      onAnimationEnd={(event) => { if (event.target === event.currentTarget) mark.onAnimationEnd() }}
      aria-label={t('message.rowLabel', { name: authorName, time: formatStamp(message.createdAt, locale) })}
      tabIndex={rowTabbable ? 0 : -1}
      data-density={density}
      data-stream-seq={message.streamSeq}
      data-message-id={message.id}
      data-mine={mine || undefined}
      data-editable={editable || undefined}
      onMouseLeave={menu.close}
      onFocus={onFocusRow}
      onKeyDown={onRowKeyDown}
      {...press}
    >
      <MessageActionBar hidden={message.deleted || editing || mobile} menu={menu} tabbable={tabbable} reactions={readOnly ? null : reactionBar} thread={canReplyInThread && threadHref ? { href: threadHref, active: threadActive } : undefined} onLater={() => void saveForLater(message.id)} entries={entries} />
      <div className="message-gutter">
        {density === 'compact'
          ? <time className="gutter-time" dateTime={message.createdAt} title={formatStamp(message.createdAt, locale)}>{clock}</time>
          : compact
            ? <time className="gutter-time" dateTime={message.createdAt} title={formatStamp(message.createdAt, locale)}>{formatDate(locale, { timeStyle: 'short' }, new Date(message.createdAt))}</time>
            : message.authorKind === 'INTEGRATION' ? <IntegrationAvatar /> : <PersonAvatar userId={message.authorId} name={authorName} />}
      </div>
      <div className="message-main">
      {density === 'compact' ? (
        // One line: time (in the gutter), author, text; a quote of the message replied to comes above it.
        <>
          {referenceNode}
          <div className="message-line">
            {headerNode}
            {textNode}
          </div>
        </>
      ) : (
        <>
          {headerNode}
          {referenceNode}
          {textNode}
        </>
      )}
      {/* A row without a header (a grouped one, or any in the compact density) has no header to carry the marker; otherwise an edit would show nowhere. */}
      {(grouped || density === 'compact') && !editing ? editedLink : null}
      <MessageEditBox edit={edit} message={message} names={names} editable={editable} readOnly={readOnly} />
      {message.replyCount > 0 && threadHref ? (
        <Link className={threadActive ? 'reply-count active' : 'reply-count'} to={threadHref} aria-current={threadActive ? 'page' : undefined}>
          <ThreadIcon />
          {message.lastReplyAt
            ? t('message.repliesLast', { count: message.replyCount, time: formatMessageTime(message.lastReplyAt, locale) })
            : t('message.replies', { count: message.replyCount })}
        </Link>
      ) : null}
      {commentCount > 0 && onShowComments ? (
        <button type="button" className="reply-count" onClick={onShowComments}>
          <ThreadIcon />
          {t('message.replies', { count: commentCount })}
        </button>
      ) : null}
      {!message.deleted ? <ReactionPills message={message} currentUserId={currentUserId} readOnly={readOnly} onToggle={(emoji) => void toggleReaction(emoji)} /> : null}
      {mobile && !message.deleted && !editing ? (
        // There is no hover on a phone: this is the visible way to the actions (a long press does the same).
        <button ref={moreButton} type="button" className="message-more" aria-haspopup="dialog" aria-label={t('message.more')} onClick={() => setSheet(true)}>
          <MoreIcon />
        </button>
      ) : null}
      {sheet ? <MessageActionSheet onClose={closeMenu} reactions={readOnly ? null : reactionBar(closeMenu)} threadHref={canReplyInThread ? threadHref : undefined} onLater={sheetLater} entries={entries} /> : null}
      {laterNote ? <p className="hint" role="status">{laterNote}</p> : null}
      {history && !message.deleted ? <MessageHistory versions={history} names={names} attachments={message.attachments} /> : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {clipboard.fallback}
      {linkShown ? <MessageLinkDialog link={linkShown} onClose={() => { setLinkShown(null); focusActions() }} /> : null}
      </div>
      {confirmDialog}
    </article>
  )
}

const Row = memo(RowView)
