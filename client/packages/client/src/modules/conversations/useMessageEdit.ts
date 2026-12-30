import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Message } from '@penfii/contracts'
import { isApiError, isNotFound, isVersionConflict, newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { keptEditBase, type KeptEdit } from '../../app/keptEdit'
import { focusIsLost } from '../../design/focusMain'
import type { useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { noAnswer } from '../../ui/lostAnswer'
import { useShortConflict } from '../markdown-editor/conflict'
import { hasRestricted } from '../markdown-editor/restricted'
import type { MarkdownEditorHandle } from '../markdown-editor/types'
import { useKeptField } from '../markdown-editor/useKeptField'
import { isBlankMarkdown } from './chatMarkdown'
import { EDIT_MESSAGE_EVENT, type EditMessageDetail } from './editLast'
import { presentMessage } from './messages'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** The edit of one message: what is typed, what it started from, the save and what a newer version makes of it. */
export function useMessageEdit(message: Message, currentUserId: string, row: {
  element: RefObject<HTMLElement | null>
  actionsButton: () => HTMLElement | null
  confirm: ReturnType<typeof useConfirm>['confirm']
  onMessage: (message: Message) => void
  onNotFound: () => void
  setError: (error: string | null) => void
  writeError: (caught: unknown) => string
}) {
  const { actionsButton, confirm, onMessage, onNotFound, setError, writeError } = row
  const { t } = useI18n()
  const [editText, setEditText] = useState<string | null>(null)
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
  // Where the focus goes when the edit ends (CA-10): the place the person started it from. `actions` is this row's
  // actions button, which is drawn again only after the edit closes.
  const returnTo = useRef<HTMLElement | 'actions' | null>(null)
  const editStart = useRef('')
  const shortConflict = useShortConflict()
  const [askUseServer, setAskUseServer] = useState(false)
  // C-5: the unsaved text of this edit, kept per tab with the version it started from, so a reload or a closed panel loses nothing.
  const kept = useKeptField(keptEditBase(currentUserId, 'message', message.id))
  function continueKept(found: KeptEdit) {
    returnTo.current = null
    editStart.current = found.initial
    setEditText(found.text)
    // Saving goes against the version the edit started from: a message changed meanwhile gives the conflict view.
    setExpectedVersion(found.version)
    setConflictBody(undefined)
    setStale(null)
  }
  useEffect(() => {
    if (editText !== null) kept.keep({ text: editText, initial: editStart.current, version: expectedVersion })
  }, [editText, expectedVersion, kept])
  function startEdit(from: HTMLElement | 'actions' | null) {
    if (!message.bodyMd) return
    // Asked again while the box is open (ArrowUp in the composer, or Edit in the phone's sheet): back into the box, with
    // what was typed. Opening it again would put the stored text over that.
    // The edit ends where it was asked for last.
    if (editText !== null) { returnTo.current = from; editor.current?.focus({ immediate: true }); return }
    // An unsaved edit waits for a choice (continue or discard) instead of being replaced by an empty one.
    kept.edit(() => openEdit(from))
  }
  function openEdit(from: HTMLElement | 'actions' | null) {
    if (!message.bodyMd) return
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
    kept.discard()
    setEditText(null)
    setConflictBody(undefined)
    setStale(null)
    const target = returnTo.current
    returnTo.current = null
    requestAnimationFrame(() => {
      const element = target === 'actions' ? actionsButton() : target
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
    const element = row.element.current
    if (!element) return
    const listener = (event: Event) => latestStart.current((event as CustomEvent<EditMessageDetail>).detail.returnTo)
    element.addEventListener(EDIT_MESSAGE_EVENT, listener)
    return () => element.removeEventListener(EDIT_MESSAGE_EVENT, listener)
  }, [row.element])

  // The box takes no typing while its save is on the way: what was typed then would go with the box when the answer comes.
  const [saving, setSaving] = useState(false)
  const savingNow = useRef(false)
  const editor = useRef<MarkdownEditorHandle>(null)
  // A box that was off has lost the keyboard: it gets it back when it stays open (the save failed or was refused).
  const wasSaving = useRef(false)
  useEffect(() => {
    if (wasSaving.current && !saving && editing && focusIsLost()) editor.current?.focus({ immediate: true })
    wasSaving.current = saving
  }, [saving, editing])

  async function saveEdit() {
    if (savingNow.current) return
    setError(null)
    if (editText === null || isBlankMarkdown(editText) || stale !== null || shortConflict.marked(editText)) return
    savingNow.current = true
    setSaving(true)
    try {
      const updated = await api.editMessage(
        message.id,
        { expectedVersion, bodyMd: editText },
        newIdempotencyKey(),
      )
      kept.saved()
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
      else setError(noAnswer(caught) ? t('lost.save') : writeError(caught))
    } finally {
      savingNow.current = false
      setSaving(false)
    }
  }

  /** Take the server copy: the edit is dropped and the row shows what the server has. */
  function takeServer() {
    if (conflictBody === undefined) return
    setAskUseServer(false)
    onMessage({ ...message, bodyMd: conflictBody, deleted: conflictBody == null, version: expectedVersion })
    endEdit()
  }
  function reapply() {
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
  }
  function discardMine() {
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
  }

  return {
    text: editText, setText: setEditText, editing, box: editBox, editor, saving, stale, conflictBody,
    askUseServer, setAskUseServer, kept, continueKept, start: startEdit, end: endEdit, cancelByKey, save: saveEdit,
    takeServer, reapply, discardMine,
  }
}
