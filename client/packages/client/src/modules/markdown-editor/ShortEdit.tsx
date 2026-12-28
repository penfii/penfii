import { useRef, useState } from 'react'
import { noteUnsent, useUnsent, type UnsentPart } from '../../app/unsent'
import { useVersionedDraft, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { ShortMarkdownField, ShortMarkdownView } from './ShortField'
import { shortLength, shortText } from '../../ui/shortCount'
import type { MarkdownEditorHandle } from './types'
import { useTextMerge } from './textDraft'
import { useShowRefusal } from '../../ui/useShowRefusal'
import type { KeptEdit } from '../../app/keptEdit'
import { useKeptField } from './useKeptField'
import { KeptEditOffer, type KeptEditPart } from './KeptEditOffer'

/**
 * A short text that is read where it is and edited in place (PFI-106): the shared Renderer for reading, the short form of the
 * Editor for writing, Save and Cancel in the box's own row. The text stays as written when the save fails (the host's
 * `errorText` says why) and when the box is left with Escape while it is changed: only the Cancel button drops it.
 */
export function ShortMarkdownEdit({ value, version, label, canEdit, maxChars, empty, editLabel, save, reread, errorText, unsent, keepOrDiscard, kept }: {
  value: string | null
  /** The stored version of `value`, where the server checks one: the save sends the version the editing started from. */
  version?: number
  label: string
  canEdit: boolean
  maxChars: number
  /** What is shown for no text, when the person may edit. */
  empty?: string
  /** The Edit button's name ("Edit description"); "Edit" when not given. */
  editLabel?: string
  /** The host's write; the text is trimmed as the server trims it (`shortText`), and an empty text is `null`. */
  /** Resolves `'conflict'` when someone else saved first; rejects when the write failed. */
  /** `read` is the value the typing started from, for a server that compares values instead of versions. */
  save: (next: string | null, version: number, read: string | null) => Promise<void | 'conflict'>
  /**
   * For a value with no version (PFI-239): after `'conflict'` this reads it again (`value` then holds the latest, which
   * is shown) and the person keeps what they wrote or discards it. Nothing is merged or saved before they choose.
   */
  keepOrDiscard?: () => Promise<unknown>
  /** Reads the value again after a conflict. */
  reread?: () => Promise<{ value: string | null; version: number }>
  errorText: (caught: unknown) => string
  /** Where the changed text is noted for the screen that replaces this one when access ends. */
  unsent?: { scope: string; part: UnsentPart }
  /** Where the unsaved edit is kept in this browser (UI-4 P-2), and what it is called where it can only be copied. */
  kept?: { base: string | null; part: KeptEditPart }
}) {
  const { t } = useI18n()
  // 0 while read; each opening is a draft of its own.
  const [editing, setEditing] = useState(0)
  const openings = useRef(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const field = useRef<MarkdownEditorHandle>(null)
  const [read, setRead] = useState(value)
  const [clash, setClash] = useState(false)
  const clashRef = useRef<HTMLDivElement>(null)
  useShowRefusal(clash, clashRef)
  const [askDiscard, setAskDiscard] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const current = value ?? ''
  const [restored, setRestored] = useState<KeptEdit | null>(null)
  const merge = useTextMerge()
  const keptField = useKeptField(kept?.base ?? null)
  const form = useVersionedDraft<string>({
    id: String(editing),
    latest: editing ? { value: current, version } : undefined,
    // With no version there is nothing to conflict over: what was typed stays, else the newest text shows.
    restore: restored ? { base: restored.initial, version: restored.version, mine: restored.text } : undefined,
    merge: version === undefined ? (base, mine, latest) => ({ merged: mine === base ? latest : mine, both: [] }) : merge.text,
  })
  const draft = form.value ?? current
  const changed = editing !== 0 && shortText(draft) !== shortText(form.baseValue ?? current)
  const tooLong = shortLength(draft) > maxChars
  const unsettled = merge.marked(draft)
  useUnsent(editing ? unsent?.scope ?? null : null, unsent?.part ?? 'body', changed ? draft : null)

  function open() {
    merge.dropped.current = 0
    openings.current += 1
    setEditing(openings.current)
    setError(null)
    setRestored(null)
    setRead(value)
    setClash(false)
    setAskDiscard(false)
  }
  /** Goes on with a kept edit: saved against what it started from, so a change made meanwhile is a conflict. */
  function resume(edit: KeptEdit) {
    open()
    setRestored(edit)
    setRead(edit.initial === '' ? null : edit.initial)
  }
  /** Leaving the box without saving. */
  function close() {
    keptField.discard()
    leave()
  }
  function leave() {
    if (unsent) noteUnsent(unsent.scope, unsent.part, null)
    setEditing(0)
    setError(null)
    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('[data-short-edit]')?.focus())
  }
  async function submit() {
    if (busy || !changed || tooLong || unsettled || clash) return
    setBusy(true)
    setError(null)
    const settle = keptField.sending()
    try {
      if ((await save(shortText(draft) === '' ? null : shortText(draft), form.baseVersion, read)) !== 'conflict') {
        settle()
        leave()
      }
      else if (keepOrDiscard) {
        await keepOrDiscard()
        setClash(true)
      }
      else form.conflict()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }
  async function readAgain(): Promise<Versioned<string>> {
    const latest = await reread!()
    // Discarding shows the latest as it is, and applying merges again: what an earlier merge left out no longer applies.
    merge.dropped.current = 0
    return { value: latest.value ?? '', version: latest.version }
  }

  if (!editing) {
    if (!value && !canEdit && !keptField.held()) return null
    return (
      <div ref={root} className="short-markdown-edit">
        {value ? <ShortMarkdownView source={value} /> : canEdit && empty ? <p className="hint">{empty}</p> : null}
        {canEdit ? <Button data-short-edit="" type="button" variant="secondary" onClick={() => keptField.edit(open)}>{editLabel ?? t('mdEditor.shortEdit')}</Button> : null}
        {kept ? <KeptEditOffer base={kept.base} part={kept.part} readOnly={!canEdit} saved={current} onContinue={resume} /> : null}
      </div>
    )
  }
  // It can no longer be written (a Sprint that ended meanwhile): what was typed stays to be copied.
  if (!canEdit) {
    return (
      <div ref={root} className="short-markdown-edit">
        {value ? <ShortMarkdownView source={value} /> : null}
        {changed ? <AccessEnded title={t('draft.gone.title')} body={t('draft.gone.body')} texts={[{ part: unsent?.part ?? 'body', text: draft }]} /> : null}
        <Button type="button" variant="secondary" onClick={close}>{t('mdEditor.shortCancel')}</Button>
      </div>
    )
  }
  return (
    <div ref={root} className="short-markdown-edit is-editing">
      <ShortLeaveGuard active={changed} onDiscard={close} />
      <ShortMarkdownField
        ref={field}
        autoFocus
        label={label}
        value={draft}
        onChange={(next) => {
          // Until something is typed the box follows the stored value, and so does what was read.
          if (!changed) setRead(value)
          form.edit(() => next)
          // With no version the stored value may have moved under the box: the edit started from what was read then.
          const initial = version === undefined ? (changed ? read ?? '' : current) : form.baseValue ?? current
          keptField.keep({ text: next, initial, version: form.baseVersion })
        }}
        maxChars={maxChars}
        disabled={busy}
        onSubmit={() => void submit()}
        onCancel={() => { if (!changed) close() }}
        send={(
          <>
            <Button type="button" onClick={() => void submit()} disabled={busy || form.applying || !changed || tooLong || unsettled || clash}>{t('mdEditor.shortSave')}</Button>
            <Button type="button" variant="secondary" onClick={close} disabled={busy}>{t('mdEditor.shortCancel')}</Button>
          </>
        )}
      />
      {merge.dropped.current > 0 ? <p className="field-error" role="alert">{t('draft.dropped', { count: merge.dropped.current })}</p> : null}
      {clash ? (
        <div className="field-conflict" role="alert" ref={clashRef} tabIndex={-1}>
          <p>{askDiscard ? t('mdEditor.conflict.discardAsk') : t('mdEditor.conflict.kept')}</p>
          <dl>
            <div><dt>{t('profile.conflict.latest')}</dt><dd>{value ? <ShortMarkdownView source={value} /> : t('profile.conflict.empty')}</dd></div>
          </dl>
          <span className="row-actions">
            {askDiscard ? (
              <>
                <Button type="button" variant="danger" onClick={close}>{t('mdEditor.conflict.discardConfirm')}</Button>
                <Button type="button" variant="ghost" onClick={() => setAskDiscard(false)}>{t('mdEditor.conflict.back')}</Button>
              </>
            ) : (
              <>
                <Button type="button" variant="secondary" onClick={() => { setRead(value); setClash(false) }}>{t('profile.conflict.keepMine')}</Button>
                <Button type="button" variant="ghost" onClick={() => setAskDiscard(true)}>{t('mdEditor.conflict.discard')}</Button>
              </>
            )}
          </span>
        </div>
      ) : null}
      {reread ? <DraftNotice draft={form} reread={readAgain} onDiscarded={keptField.discard} describe={() => ({ name: label, latest: form.latestValue ?? '' })} /> : null}
      {error ? <p className="field-error" role="alert">{error}</p> : null}
    </div>
  )
}
