import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { Message, MessageVersion } from '@penfii/contracts'
import { Link, useParams, useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, isNotFound, isVersionConflict, newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { useTargetMark } from './useTargetMark'
import { canDeleteMessage } from '../spaces/capabilities'
import { queries } from '../../queries'
import { formatDate, formatMessageTime, formatStamp } from '../../format'
import { displayedMinute } from './group'
import { useI18n } from '../../i18n/I18nProvider'
import type { DisplayNames } from '../../markdown/env'
import { MarkdownEditor } from '../markdown-editor/MarkdownEditor'
import { hasRestricted } from '../markdown-editor/restricted'
import type { FileProvider } from '../markdown-editor/types'
import { useShortConflict } from '../markdown-editor/conflict'
import { ChatBody, copyableMarkdown, isBlankMarkdown, markdownBytes, useChatMentions } from './chatMarkdown'
import { useMentionNameOf } from '../../markdown/env'
import { useReferenceText } from '../../markdown/useReferenceText'
import { MentionSearchContext } from './useMentionSearch'
import { errorText } from '../../ui/errorText'
import { isOfflineRefusal, useClearWhenOnline } from '../../app/offlineWrites'
import { dropKeptEdit, focusKeptEdit, keepEdit, keptEditBase, type KeptEdit } from '../../app/keptEdit'
import { KeptEditOffer } from '../markdown-editor/KeptEditOffer'
import { Avatar, Button, useConfirm } from '../../design/ui'
import { AuthorCard, IntegrationAvatar } from '../people/AuthorCard'
import { BookmarkIcon, CopyIcon, HistoryIcon, LinkIcon, MoreIcon, PencilIcon, PlusIcon, ReactionAddIcon, ThreadIcon, TrashIcon, UnreadIcon } from '../../design/icons'
import { MessageBody } from './MessageBody'
import { prefillFromMessage, rememberPrefill } from '../work/fromChat'
import { CREATE_PANEL, CREATE_KEYS } from '../work/panelParam'
import { MessageReference } from './ReplyQuote'
import { presentMessage } from './messages'
import { REACTION_EMOJI, reactionCount, reactionPressed, withToggledReaction } from './reactions'
import { useShown } from './useShown'
import { EDIT_MESSAGE_EVENT, type EditMessageDetail } from './editLast'
import { Sheet } from '../../design/Sheet'
import { useIsMobile } from '../../design/useIsMobile'
import { useLongPress } from '../../design/useLongPress'
import { queryKeys } from '../../queryKeys'
import { useClipboardCopy, writeClipboard } from '../../ui/clipboard'
import { notify } from '../../design/notices'
import { REPLY_FOCUS_STATE, messageHref } from './messageHref'
import { MenuEntries, siblingRow, useBarTip, useRovingBar, type MenuEntry } from './messageActions'
import { MessageLinkDialog } from './MessageLinkDialog'
import { useChatDensity } from './chatPreferences'
import { readOnlyReason } from '../spaces/lifecycle'
import { markWorded } from '../../ui/errorText'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function MessageRow({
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
  const searchMentions = useContext(MentionSearchContext)
  const ref = useShown(scrollRoot, message.streamSeq, onVisible)
  const mark = useTargetMark(ref, targeted)
  const [editText, setEditText] = useState<string | null>(null)
  const noFilesInEdit = useMemo<FileProvider>(() => ({ canAttach: { reason: t('edit.noFiles') }, upload: () => Promise.reject(new Error(t('edit.noFiles'))) }), [t])
  const editBox = useRef<HTMLDivElement>(null)
  const editing = editText !== null
  // On a phone the composer sits right under the list: bring the whole edit form, with its buttons, into view.
  useEffect(() => {
    if (editing) editBox.current?.scrollIntoView?.({ block: 'nearest' })
  }, [editing])
  const [expectedVersion, setExpectedVersion] = useState(message.version)
  const [conflictBody, setConflictBody] = useState<string | null | undefined>(undefined)
  /** Hidden references of the text being edited that a newer version could not keep (decision I3): the way on is not chosen yet. */
  const [stale, setStale] = useState<number | null>(null)
  const mentions = useChatMentions(searchMentions)
  const maxBytes = useQuery(queries.serverInfo()).data?.limits.messageBodyMaxBytes
  const [history, setHistory] = useState<MessageVersion[] | null>(null)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [more, setMore] = useState(false)
  // On a phone a long press opens the message's actions as a bottom sheet (the hover toolbar needs a mouse).
  const [sheet, setSheet] = useState(false)
  const mobile = useIsMobile()
  const press = useLongPress(() => setSheet(true), mobile)
  const closeMenu = () => { setMore(false); setSheet(false) }
  const menuRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  // The menu hangs below the message; at the end of the list it is brought into view instead of left under the composer.
  useEffect(() => {
    if (!more) return
    menuRef.current?.scrollIntoView({ block: 'nearest' })
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [more])
  /** Arrow keys move between the items; Escape closes the menu and returns to its button. */
  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      setMore(false)
      toggleRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    event.preventDefault()
  }
  const { workspaceId = '', conversationId = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 && conversationId.length > 0 })
  /**
   * Opens the Ticket form beside the chat, starting from this message's own text. The menu is closed by `done` only after
   * the address has moved: on a phone the sheet owns a history entry and steps back off it when it closes, so a sheet that
   * closes first (while the form is still being prepared) has its Back run after the form's push and undoes it (S2, WebKit).
   */
  async function makeTicket(done: () => void) {
    try {
      const channel = space.data?.channels.find((item) => item.conversationId === conversationId)
      const known: Record<string, string> = { ...names }
      const { parseRefs } = await import('../../markdown/excerpt')
      for (const ref of parseRefs(message.bodyMd ?? '')) {
        const name = ref.kind === 'user' ? nameOf(ref.id) : undefined
        if (name) known[ref.id] = name
      }
      rememberPrefill(message.id, await prefillFromMessage(message, known))
      const next = new URLSearchParams(searchParams)
      for (const key of CREATE_KEYS) next.delete(key)
      next.set('panel', CREATE_PANEL)
      // A Project that is archived takes no new Ticket, so the form is not tied to it (nor to that channel); the person picks one.
      const channelProject = space.data?.projects.find((item) => item.id === channel?.projectId)
      if (channel?.projectId && channelProject && !channelProject.archivedAt) {
        next.set('newProject', channel.projectId)
        next.set('newChannel', channel.id)
      }
      next.set('newAssignee', currentUserId)
      next.set('newFromConv', conversationId)
      next.set('newFromMsg', message.id)
      next.set('newFromRoot', message.threadRootId ?? message.id)
      setSearchParams(next)
    } finally {
      done()
    }
  }
  const queryClient = useQueryClient()
  const [laterNote, setLaterNote] = useState('')
  async function saveForLater(messageId: string) {
    try {
      await api.addLater(workspaceId, messageId, null, 'MESSAGE')
      await queryClient.invalidateQueries({ queryKey: queryKeys.all.later })
      setLaterNote(t('saved.later.addedMessage'))
      window.setTimeout(() => setLaterNote(''), 2500)
    } catch {
      setLaterNote(t('error.generic'))
    }
  }
  const [busyEmoji, setBusyEmoji] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const clearOffline = useCallback(() => setError((now) => (now === t('offline.write') ? null : now)), [t])
  useClearWhenOnline(error === t('offline.write'), clearOffline)
  // The refusal "the channel became read-only" is true only while it is: when the Team is restored the line goes, the typed text stays, and any other error is left as it is.
  const wasReadOnly = useRef(readOnly)
  useEffect(() => {
    if (wasReadOnly.current && !readOnly) setError((now) => (now === t('message.readOnlyRefused') || now === t('life.refused.project') || now === t('life.refused.channel') ? null : now))
    wasReadOnly.current = readOnly
  }, [readOnly, t])
  const clipboard = useClipboardCopy()
  const mine = message.authorId === currentUserId
  const editable = mine && !message.deleted && Boolean(message.bodyMd)
  // Where the focus goes when the edit ends (CA-10): the place the person started it from. `actions` is this row's
  // actions button, which is drawn again only after the edit closes.
  const returnTo = useRef<HTMLElement | 'actions' | null>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const editStart = useRef('')
  const shortConflict = useShortConflict()
  const [askUseServer, setAskUseServer] = useState(false)
  // C-5: the unsaved text of this edit, kept per tab with the version it started from, so a reload or a closed panel loses nothing.
  const keptBase = keptEditBase(currentUserId, 'message', message.id)
  function continueKept(kept: KeptEdit) {
    returnTo.current = null
    editStart.current = kept.initial
    setEditText(kept.text)
    // Saving goes against the version the edit started from: a message changed meanwhile gives the conflict view.
    setExpectedVersion(kept.version)
    setConflictBody(undefined)
    setStale(null)
  }
  useEffect(() => {
    if (editText !== null) keepEdit(keptBase, { text: editText, initial: editStart.current, version: expectedVersion })
  }, [editText, expectedVersion, keptBase])
  function startEdit(from: HTMLElement | 'actions' | null) {
    if (!message.bodyMd) return
    // An unsaved edit waits for a choice (continue or discard) instead of being replaced by an empty one.
    if (focusKeptEdit(keptBase)) return
    returnTo.current = from
    // The stored text ends with a line break; the box shows the text without an empty last line.
    const start = message.bodyMd.replace(/\n+$/, '')
    editStart.current = start
    setEditText(start)
    setExpectedVersion(message.version)
    setConflictBody(undefined)
    setStale(null)
  }
  function endEdit() {
    dropKeptEdit(keptBase)
    setEditText(null)
    setConflictBody(undefined)
    setStale(null)
    const target = returnTo.current
    returnTo.current = null
    requestAnimationFrame(() => {
      const element = target === 'actions' ? (moreButton.current ?? toggleRef.current) : target
      if (element?.isConnected) element.focus({ preventScroll: true })
    })
  }
  // Escape keeps a changed text unless the person chooses to drop it.
  async function cancelByKey() {
    if (editText === editStart.current) { endEdit(); return }
    const drop = await confirm({ title: t('message.editLeave.title'), body: t('message.editLeave.body'), confirmLabel: t('message.editLeave.discard'), dismissLabel: t('message.editLeave.keep') })
    if (drop) endEdit()
  }
  // ArrowUp in an empty composer (CC-27).
  const latestStart = useRef(startEdit)
  latestStart.current = startEdit
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const listener = (event: Event) => latestStart.current((event as CustomEvent<EditMessageDetail>).detail.returnTo)
    element.addEventListener(EDIT_MESSAGE_EVENT, listener)
    return () => element.removeEventListener(EDIT_MESSAGE_EVENT, listener)
  }, [ref])

  /** The text of a refused write: a channel that turned read-only says why in the person's language (the edit box keeps the text). */
  function writeError(caught: unknown): string {
    if (isApiError(caught) && caught.status === 409 && caught.code === 'channel_read_only') {
      markWorded(caught)
      // The Project or the channel itself is archived (PFI-156); anything else keeps the Team wording.
      const reason = readOnlyReason(caught)
      return reason === 'PROJECT' ? t('life.refused.project') : reason === 'CHANNEL' ? t('life.refused.channel') : t('message.readOnlyRefused')
    }
    if (isOfflineRefusal(caught)) return t('offline.write')
    return errorText(caught, t('error.generic'), t('error.dbUnavailable'))
  }

  async function saveEdit() {
    setError(null)
    try {
      if (editText === null || isBlankMarkdown(editText) || stale !== null || shortConflict.marked(editText)) return
      const updated = await api.editMessage(
        message.id,
        { expectedVersion, bodyMd: editText },
        newIdempotencyKey(),
      )
      endEdit()
      onMessage(presentMessage(updated))
    } catch (caught) {
      if (isVersionConflict(caught)) {
        const details = isApiError(caught) && isRecord(caught.details) ? caught.details : null
        const version = details && typeof details.version === 'number' ? details.version : null
        if (details && version !== null && 'bodyMd' in details) {
          setConflictBody(typeof details.bodyMd === 'string' ? details.bodyMd : null)
          setExpectedVersion(version)
          // The newer text has its own hidden-reference tokens; the ones in this text were issued for the older version, so this
          // text cannot be saved as it is. It stays as written and the Editor offers the merge, references carried (M63).
          if (editText !== null && hasRestricted(editText)) setStale(1)
          return
        }
        setError(t('edit.conflict'))
        return
      }
      if (isNotFound(caught)) onNotFound()
      else setError(writeError(caught))
    }
  }

  async function remove() {
    if (!(await confirm({ title: t('message.delete'), body: t('message.deleteConfirm'), confirmLabel: t('message.delete') }))) return
    setError(null)
    try {
      await api.deleteMessage(message.id, newIdempotencyKey())
      onMessage({ ...message, deleted: true, bodyMd: null })
    } catch (caught) {
      if (isNotFound(caught)) onNotFound()
      else setError(writeError(caught))
    }
  }

  async function toggleReaction(emoji: string) {
    if (busyEmoji) return
    setBusyEmoji(emoji)
    const previous = message
    onMessage(withToggledReaction(message, emoji, currentUserId))
    const mineReaction = previous.reactions.some(
      (reaction) => reaction.emoji === emoji && reactionPressed(reaction, currentUserId),
    )
    try {
      const key = newIdempotencyKey()
      if (mineReaction) await api.deleteReaction(message.id, { emoji }, key)
      else await api.putReaction(message.id, { emoji }, key)
    } catch (caught) {
      onMessage(previous)
      if (isNotFound(caught)) onNotFound()
      else setError(writeError(caught))
    } finally {
      setBusyEmoji(null)
    }
  }

  async function copyText() {
    const text = message.bodyMd ? await copyableMarkdown(message.bodyMd, nameOf, referenceUrl, t('mention.unknown')) : ''
    closeMenu()
    if (!(await clipboard.copy(text))) setError(t('message.copyFailed'))
  }

  async function showHistory() {
    setError(null)
    try {
      const versions = await api.messageHistory(message.id)
      setHistory(versions.versions)
    } catch (caught) {
      if (isNotFound(caught)) onNotFound()
      else setError(writeError(caught))
    }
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

  // In the phone's sheet a reaction is a one-step choice: it is sent and the sheet closes.
  const reactionBar = (after?: () => void) => (
  <div className="reaction-bar" aria-label={t('reactions.toggle')}>
    {REACTION_EMOJI.map((emoji) => {
      const reaction = (message.reactions ?? []).find((item) => item.emoji === emoji)
      const pressed = reactionPressed(reaction, currentUserId)
      return (
        <button
          key={emoji}
          type="button"
          aria-pressed={pressed}
          aria-label={`${t('reactions.toggle')} ${emoji}`}
          disabled={busyEmoji === emoji}
          onClick={() => { void toggleReaction(emoji); after?.() }}
        >
          {emoji}
        </button>
      )
    })}
  </div>
  )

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
  // An archived Project takes no new Ticket: with none left to make one in, the entry is not offered (hidden, not disabled).
  const ticketProjects = space.data?.projects.filter((project) => !project.archivedAt)
  const canMakeTicket = Boolean(conversationId) && !message.deleted && (ticketProjects === undefined || ticketProjects.length > 0)
  /** A message of the main list opens its thread; a reply inside a thread has no thread of its own. */
  const canReplyInThread = Boolean(threadHref) && !readOnly
  const entries: MenuEntry[] = []
  if (conversationId) entries.push({ kind: 'item', id: 'link', label: t('message.copyLink'), icon: <LinkIcon />, run: () => void copyLink() })
  entries.push({ kind: 'item', id: 'copy', label: t('message.copy'), icon: <CopyIcon />, run: () => void copyText() })
  if (canMakeTicket) entries.push({ kind: 'item', id: 'ticket', label: t('message.makeTicket'), icon: <PlusIcon />, run: () => { void makeTicket(closeMenu) } })
  entries.push({ kind: 'item', id: 'unread', label: t('message.markUnread'), icon: <UnreadIcon />, run: () => { closeMenu(); onManualUnread(message.streamSeq) } })
  if (onComment && !readOnly) entries.push({ kind: 'item', id: 'reply-here', label: t('message.replyHere'), icon: <ThreadIcon />, pressed: commentActive ?? false, run: () => { closeMenu(); onComment() } })
  if (onReply && !readOnly) entries.push({ kind: 'item', id: 'reply', label: t('message.threadReply'), icon: <ThreadIcon />, pressed: replyActive ?? false, run: () => { closeMenu(); onReply() } })
  if (mine && !readOnly) entries.push({ kind: 'item', id: 'edit', label: t('message.edit'), icon: <PencilIcon />, run: () => { closeMenu(); startEdit('actions') } })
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
  const roving = useRovingBar(tabbable, 2 + (readOnly ? 0 : 1) + (canReplyInThread ? 1 : 0))
  const barTip = useBarTip(roving.bar)
  const [pickerOpen, setPickerOpen] = useState(false)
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
  const replyLabel = t('message.replyInThread')

  const bar = !message.deleted && editText === null && !mobile ? (
    // Not while editing: the bar would cover the edit box (CA-10). First in the row, so one Tab from the row reaches it.
    <div
      className="hover-actions"
      role="toolbar"
      aria-label={t('message.barLabel')}
      ref={roving.bar}
      onKeyDown={roving.onKeyDown}
      onFocus={(event) => { roving.onFocus(event); barTip.handlers.onFocus(event) }}
      onBlur={barTip.handlers.onBlur}
      onPointerOver={barTip.handlers.onPointerOver}
      onPointerLeave={barTip.handlers.onPointerLeave}
      onClick={barTip.handlers.onClick}
    >
      {readOnly ? null : (
        <>
          <span className="bar-react">
            <button
              type="button"
              className="bar-button"
              data-bar-item
              data-tip={t('message.react')}
              tabIndex={roving.tabIndexOf(0)}
              aria-label={t('message.react')}
              aria-haspopup="true"
              aria-expanded={pickerOpen}
              onClick={() => setPickerOpen((open) => !open)}
              onKeyDown={(event) => { if (event.key === 'Escape' && pickerOpen) { event.stopPropagation(); setPickerOpen(false) } }}
            >
              <ReactionAddIcon />
            </button>
            {pickerOpen ? <div className="reaction-popover">{reactionBar(() => setPickerOpen(false))}</div> : null}
          </span>
          <span className="bar-divider" aria-hidden="true" />
        </>
      )}
      {canReplyInThread && threadHref ? (
        <Link
          className="bar-button bar-reply thread-open"
          to={threadHref}
          state={{ [REPLY_FOCUS_STATE]: true }}
          data-bar-item
          data-tip={replyLabel}
          tabIndex={roving.tabIndexOf(readOnly ? 0 : 1)}
          aria-label={replyLabel}
          aria-current={threadActive ? 'page' : undefined}
        >
          <ThreadIcon />
          <span aria-hidden="true">{t('message.replyShort')}</span>
        </Link>
      ) : null}
      <button type="button" className="bar-button hover-later" data-bar-item data-tip={t('saved.later.addMessage')} tabIndex={roving.tabIndexOf((readOnly ? 0 : 1) + (canReplyInThread ? 1 : 0))} aria-label={t('saved.later.addMessage')} onClick={() => void saveForLater(message.id)}>
        <BookmarkIcon />
      </button>
      <button
        type="button"
        className="bar-button more-toggle"
        ref={toggleRef}
        data-bar-item
        data-tip={t('message.more')}
        tabIndex={roving.tabIndexOf((readOnly ? 0 : 1) + (canReplyInThread ? 1 : 0) + 1)}
        aria-haspopup="menu"
        aria-expanded={more}
        aria-label={t('message.more')}
        onClick={() => setMore((current) => !current)}
      >
        <MoreIcon />
      </button>
      {barTip.tip ? <span className="bar-tip" aria-hidden="true" data-end={barTip.tip.end ? '' : undefined} style={barTip.tip.end ? undefined : { left: barTip.tip.left }}>{barTip.tip.text}</span> : null}
      {more ? (
        <div className="hover-menu" role="menu" aria-label={t('message.more')} ref={menuRef} onKeyDown={onMenuKey}>
          <MenuEntries entries={entries} />
        </div>
      ) : null}
    </div>
  ) : null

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
      onMouseLeave={() => { setMore(false); setPickerOpen(false) }}
      onFocus={onFocusRow}
      onKeyDown={onRowKeyDown}
      {...press}
    >
      {bar}
      <div className="message-gutter">
        {density === 'compact'
          ? <time className="gutter-time" dateTime={message.createdAt} title={formatStamp(message.createdAt, locale)}>{clock}</time>
          : compact
            ? <time className="gutter-time" dateTime={message.createdAt} title={formatStamp(message.createdAt, locale)}>{formatDate(locale, { timeStyle: 'short' }, new Date(message.createdAt))}</time>
            : message.authorKind === 'INTEGRATION' ? <IntegrationAvatar /> : <Avatar name={authorName} />}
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
      {conflictBody !== undefined ? (
        <div className="conflict">
          <p>{t('edit.conflict')}</p>
          <div>
            <h4>{t('edit.server')}</h4>
            <MessageBody message={{ deleted: conflictBody == null, bodyMd: conflictBody }} names={names} linkFiles={message.attachments} />
          </div>
          <div>
            <h4>{t('edit.local')}</h4>
            {editText !== null ? <ChatBody source={editText} names={names} attachments={message.attachments} /> : null}
          </div>
          <div className="conflict-actions">
            {askUseServer ? (
              <>
                <p>{t('edit.useServerAsk')}</p>
                <Button type="button" variant="ghost" onClick={() => setAskUseServer(false)}>{t('edit.back')}</Button>
                <Button
                  type="button"
                  variant="danger"
                  autoFocus
                  onClick={() => {
                    // Take the server copy: the edit is dropped and the row shows what the server has.
                    setAskUseServer(false)
                    onMessage({ ...message, bodyMd: conflictBody, deleted: conflictBody == null, version: expectedVersion })
                    endEdit()
                  }}
                >
                  {t('edit.useServerConfirm')}
                </Button>
              </>
            ) : (
              // M63: dropping the edit is said by the button and asked once more.
              <Button type="button" variant="secondary" onClick={() => setAskUseServer(true)}>{t('edit.useServer')}</Button>
            )}
            <Button type="button" disabled={stale !== null} onClick={() => void saveEdit()}>{t('edit.keepMine')}</Button>
          </div>
        </div>
      ) : null}
      {editText === null && editable ? <KeptEditOffer base={keptBase} onContinue={continueKept} /> : null}
      {editText !== null ? (
        <div className="edit-box" ref={editBox}>
          <MarkdownEditor
            value={editText}
            onChange={setEditText}
            context="message-edit"
            // As in every edit (PFI-102): Enter breaks the line, Ctrl or ⌘ with Enter saves. A message edit takes text only, and a
            // pasted, dropped or picked file says so instead of being ignored.
            submit="mod-enter"
            files={noFilesInEdit}
            onSubmit={() => void saveEdit()}
            onCancel={() => void cancelByKey()}
            toolbar="compact"
            label={t('edit.local')}
            autoFocus
            mentions={mentions}
            renderPreview={(text) => <ChatBody source={text} names={names} attachments={message.attachments} />}
            maxBytes={typeof maxBytes === 'number' ? maxBytes : null}
            conflict={stale !== null ? {
              onReapply: () => {
                // A message deleted meanwhile has nothing to re-apply on: only dropping the edit is offered then.
                if (conflictBody == null || editText === null) return null
                const latest = conflictBody.replace(/\n+$/, '')
                const merged = shortConflict.reapply(editStart.current, editText, latest)
                onMessage({ ...message, bodyMd: conflictBody, version: expectedVersion })
                editStart.current = latest
                setEditText(merged.text)
                setConflictBody(undefined)
                setStale(null)
                return merged
              },
              onDiscard: () => {
              // Edit the newer text (it carries its own hidden-reference tokens); what was typed here is dropped. A message that
              // was deleted meanwhile has nothing to edit: the row shows that.
              if (conflictBody == null) {
                onMessage({ ...message, bodyMd: null, deleted: true, version: expectedVersion })
                setEditText(null)
              } else {
                onMessage({ ...message, bodyMd: conflictBody, version: expectedVersion })
                editStart.current = conflictBody
                setEditText(conflictBody)
              }
                setConflictBody(undefined)
                setStale(null)
              },
            } : null}
            send={(
              <>
                <Button type="button" variant="secondary" onClick={endEdit}>{t('edit.cancel')}</Button>
                <Button type="button" disabled={stale !== null || (typeof maxBytes === 'number' && editText !== null && markdownBytes(editText) > maxBytes)} onClick={() => void saveEdit()}>
                  {t('message.save')}
                </Button>
              </>
            )}
          />
        </div>
      ) : null}
      {message.replyCount > 0 && threadHref ? (
        <Link className={threadActive ? 'reply-count active' : 'reply-count'} to={threadHref} aria-current={threadActive ? 'page' : undefined}>
          <ThreadIcon />
          {message.lastReplyAt
            ? t('message.repliesLast', { count: String(message.replyCount), time: formatMessageTime(message.lastReplyAt, locale) })
            : t('message.replies', { count: String(message.replyCount) })}
        </Link>
      ) : null}
      {commentCount > 0 && onShowComments ? (
        <button type="button" className="reply-count" onClick={onShowComments}>
          <ThreadIcon />
          {t('message.replies', { count: String(commentCount) })}
        </button>
      ) : null}
      {!message.deleted && (message.reactions ?? []).some((reaction) => reactionCount(reaction) > 0) ? (
        <div className="reaction-pills">
          {(message.reactions ?? []).filter((reaction) => reactionCount(reaction) > 0).map((reaction) => (
            <button
              key={reaction.emoji}
              type="button"
              aria-pressed={reactionPressed(reaction, currentUserId)}
              disabled={readOnly}
              onClick={() => void toggleReaction(reaction.emoji)}
            >
              {reaction.emoji} {reactionCount(reaction)}
            </button>
          ))}
        </div>
      ) : null}
      {mobile && !message.deleted ? (
        // There is no hover on a phone: this is the visible way to the actions (a long press does the same).
        <button ref={moreButton} type="button" className="message-more" aria-haspopup="dialog" aria-label={t('message.more')} onClick={() => setSheet(true)}>
          <MoreIcon />
        </button>
      ) : null}
      {sheet ? (
        <Sheet open title={t('message.more')} onClose={closeMenu}>
          {readOnly ? null : <div className="m-sheet-reactions">{reactionBar(closeMenu)}</div>}
          <div className="m-sheet-menu" role="menu" aria-label={t('message.more')}>
            {canReplyInThread && threadHref ? (
              <Link role="menuitem" to={threadHref} state={{ [REPLY_FOCUS_STATE]: true }} onClick={() => closeMenu()}><span className="menu-icon" aria-hidden="true"><ThreadIcon /></span><span>{t('message.replyShort')}</span></Link>
            ) : null}
            <button type="button" role="menuitem" onClick={sheetLater}><span className="menu-icon" aria-hidden="true"><BookmarkIcon /></span><span>{t('saved.later.addMessage')}</span></button>
            <hr className="menu-separator" />
            <MenuEntries entries={entries} />
          </div>
        </Sheet>
      ) : null}
      {laterNote ? <p className="hint" role="status">{laterNote}</p> : null}
      {history && !message.deleted ? (
        <div className="history">
          <h4>{t('history.title')}</h4>
          {history.map((version) => (
            <div key={version.version}>
              <span>v{version.version}</span>
              <MessageBody message={{ deleted: version.bodyMd == null, bodyMd: version.bodyMd }} names={names} linkFiles={message.attachments} />
            </div>
          ))}
        </div>
      ) : null}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {clipboard.fallback}
      {linkShown ? <MessageLinkDialog link={linkShown} onClose={() => { setLinkShown(null); focusActions() }} /> : null}
      </div>
      {confirmDialog}
    </article>
  )
}
