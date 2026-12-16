import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { Message, MessageVersion } from '@penfii/contracts'
import { Link, useParams, useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, isNotFound, isVersionConflict, newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { canDeleteMessage } from '../spaces/capabilities'
import { queries } from '../../queries'
import { formatStamp } from '../../format'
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
import { BookmarkIcon, MoreIcon, ThreadIcon } from '../../design/icons'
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
import { useClipboardCopy } from '../../ui/clipboard'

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
  compact?: boolean
  /** The channel is read-only (its Team is archived): the actions that write (react, reply, comment, edit, delete) are not offered. */
  readOnly?: boolean
}) {
  const { locale, t } = useI18n()
  const nameOf = useMentionNameOf(names)
  const referenceUrl = useReferenceText('url')
  const searchMentions = useContext(MentionSearchContext)
  const ref = useShown(scrollRoot, message.streamSeq, onVisible)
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
      if (channel?.projectId) {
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
    if (wasReadOnly.current && !readOnly) setError((now) => (now === t('message.readOnlyRefused') ? null : now))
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
    if (isApiError(caught) && caught.status === 409 && caught.code === 'channel_read_only') return t('message.readOnlyRefused')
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
  const menuItems = (
    <>
    {threadHref ? <Link role="menuitem" to={threadHref} onClick={() => closeMenu()}>{t('message.openThread')}</Link> : null}
    {onComment && !readOnly ? (
      <button type="button" role="menuitem" aria-pressed={commentActive ?? false} onClick={() => { closeMenu(); onComment() }}>
        {t('message.threadReply')}
      </button>
    ) : null}
    {onReply && !readOnly ? (
      <button type="button" role="menuitem" aria-pressed={replyActive ?? false} onClick={() => { closeMenu(); onReply() }}>
        {t('message.threadReply')}
      </button>
    ) : null}
    <button type="button" role="menuitem" onClick={() => void copyText()}>
      {t('message.copy')}
    </button>
    {conversationId && !message.deleted ? (
      <button type="button" role="menuitem" onClick={() => { void makeTicket(closeMenu) }}>
        {t('message.makeTicket')}
      </button>
    ) : null}
    <button type="button" role="menuitem" onClick={() => { closeMenu(); void saveForLater(message.id) }}>
      {t('saved.later.addMessage')}
    </button>
    <button type="button" role="menuitem" onClick={() => { closeMenu(); onManualUnread(message.streamSeq) }}>
      {t('message.markUnread')}
    </button>
    {mine ? (
      <>
        {readOnly ? null : (
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              closeMenu()
              startEdit('actions')
            }}
          >
            {t('message.edit')}
          </button>
        )}
        <button type="button" role="menuitem" onClick={() => { closeMenu(); void showHistory() }}>
          {t('message.history')}
        </button>
      </>
    ) : null}
    {!readOnly && canDeleteMessage(message, currentUserId, channelRole) ? (
      <>
        <hr className="menu-separator" />
        <button type="button" role="menuitem" className="menu-danger" onClick={() => { closeMenu(); void remove() }}>
          {t('message.delete')}
        </button>
      </>
    ) : null}
    </>
  )

  return (
    <article
      ref={ref}
      className={[compact ? 'message compact' : 'message group-start', threadActive ? 'thread-active' : '', targeted ? 'message-target' : ''].filter(Boolean).join(' ')}
      aria-current={targeted ? 'location' : undefined}
      data-stream-seq={message.streamSeq}
      data-message-id={message.id}
      data-mine={mine || undefined}
      data-editable={editable || undefined}
      onMouseLeave={() => setMore(false)}
      {...press}
    >
      <div className="message-gutter">
        {compact ? null : message.authorKind === 'INTEGRATION' ? <IntegrationAvatar /> : <Avatar name={names[message.authorId] || message.authorDisplayName || message.authorId} />}
      </div>
      <div className="message-main">
      {compact ? null : <header className="message-meta">
        <AuthorCard workspaceId={workspaceId} userId={message.authorId} name={names[message.authorId] || message.authorDisplayName || message.authorId} authorKind={message.authorKind} />
        <span aria-hidden="true">·</span>
        <time dateTime={message.createdAt} title={formatStamp(message.createdAt, locale)}>
          {displayedMinute(message.createdAt, locale) ?? message.createdAt}
        </time>
        {editedLink}
      </header>}
      {message.replyToId ? (
        <MessageReference
          name={referenced ? names[referenced.authorId] || referenced.authorDisplayName || referenced.authorId : ''}
          message={referenced ?? null}
          onOpen={referenced && onOpenReference ? () => onOpenReference(referenced.id) : undefined}
        />
      ) : null}
      {editing ? null : <MessageBody message={message} names={names} />}
      {/* A grouped (compact) row has no header, so the marker follows the text; otherwise an edit would show nowhere. */}
      {compact && !editing ? editedLink : null}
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
          {t('message.replies', { count: String(message.replyCount) })}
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
      {!message.deleted && editText === null ? (
        // Not while editing: the bar would cover the edit box (CA-10).
        <div className="hover-actions">
          {readOnly ? null : reactionBar()}
          {threadHref ? (
            <Link
              className="thread-open"
              to={threadHref}
              aria-label={t('message.openThread')}
              title={t('message.openThread')}
              aria-current={threadActive ? 'page' : undefined}
            >
              <ThreadIcon />
            </Link>
          ) : null}
          <button type="button" className="hover-later" title={t('saved.later.addMessage')} onClick={() => void saveForLater(message.id)}>
            <BookmarkIcon />
            <span className="visually-hidden">{t('saved.later.addMessage')}</span>
          </button>
          <button type="button" className="more-toggle" ref={toggleRef} aria-haspopup="menu" aria-expanded={more} aria-label={t('message.more')} title={t('message.more')} onClick={() => setMore((current) => !current)}>
            <MoreIcon />
          </button>
          {more ? (
            <div className="hover-menu" role="menu" aria-label={t('message.more')} ref={menuRef} onKeyDown={onMenuKey}>
            {menuItems}
            </div>
          ) : null}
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
          <div className="m-sheet-menu" role="menu" aria-label={t('message.more')}>{menuItems}</div>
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
      </div>
      {confirmDialog}
    </article>
  )
}
