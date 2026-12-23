import { useRef, useState } from 'react'
import { noteUnsent, useUnsent, type UnsentPart } from '../../app/unsent'
import { useVersionedDraft, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { ShortLeaveGuard } from './ShortLeaveGuard'
import { ShortMarkdownField, ShortMarkdownView } from './ShortField'
import { shortLength, shortText } from './shortCount'
import type { MarkdownEditorHandle } from './types'
import { useTextMerge } from './textDraft'

/**
 * A short text that is read where it is and edited in place (PFI-106): the shared Renderer for reading, the short form of the
 * Editor for writing, Save and Cancel in the box's own row. The text stays as written when the save fails (the host's
 * `errorText` says why) and when the box is left with Escape while it is changed: only the Cancel button drops it.
 */
export function ShortMarkdownEdit({ value, version, label, canEdit, maxChars, empty, editLabel, save, reread, errorText, unsent }: {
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
  save: (next: string | null, version: number) => Promise<void | 'conflict'>
  /** Reads the value again after a conflict. */
  reread?: () => Promise<{ value: string | null; version: number }>
  errorText: (caught: unknown) => string
  /** Where the changed text is noted for the screen that replaces this one when access ends. */
  unsent?: { scope: string; part: UnsentPart }
}) {
  const { t } = useI18n()
  // 0 while read; each opening is a draft of its own.
  const [editing, setEditing] = useState(0)
  const openings = useRef(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const field = useRef<MarkdownEditorHandle>(null)
  const root = useRef<HTMLDivElement>(null)
  const current = value ?? ''
  const merge = useTextMerge()
  const form = useVersionedDraft<string>({
    id: String(editing),
    latest: editing ? { value: current, version } : undefined,
    // With no version there is nothing to conflict over: what was typed stays, else the newest text shows.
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
  }
  function close() {
    if (unsent) noteUnsent(unsent.scope, unsent.part, null)
    setEditing(0)
    setError(null)
    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('[data-short-edit]')?.focus())
  }
  async function submit() {
    if (busy || !changed || tooLong || unsettled) return
    setBusy(true)
    setError(null)
    try {
      if ((await save(shortText(draft) === '' ? null : shortText(draft), form.baseVersion)) === 'conflict') form.conflict()
      else close()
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
    if (!value && !canEdit) return null
    return (
      <div ref={root} className="short-markdown-edit">
        {value ? <ShortMarkdownView source={value} /> : canEdit && empty ? <p className="hint">{empty}</p> : null}
        {canEdit ? <Button data-short-edit="" type="button" variant="secondary" onClick={open}>{editLabel ?? t('mdEditor.shortEdit')}</Button> : null}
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
        onChange={(next) => form.edit(() => next)}
        maxChars={maxChars}
        disabled={busy}
        onSubmit={() => void submit()}
        onCancel={() => { if (!changed) close() }}
        send={(
          <>
            <Button type="button" onClick={() => void submit()} disabled={busy || form.applying || !changed || tooLong || unsettled}>{t('mdEditor.shortSave')}</Button>
            <Button type="button" variant="secondary" onClick={close} disabled={busy}>{t('mdEditor.shortCancel')}</Button>
          </>
        )}
      />
      {merge.dropped.current > 0 ? <p className="field-error" role="alert">{t('draft.dropped', { count: String(merge.dropped.current) })}</p> : null}
      {reread ? <DraftNotice draft={form} reread={readAgain} describe={() => ({ name: label, latest: form.latestValue ?? '' })} /> : null}
      {error ? <p className="field-error" role="alert">{error}</p> : null}
    </div>
  )
}
