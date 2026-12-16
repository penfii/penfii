import { useRef, useState } from 'react'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { ShortLeaveGuard } from './ShortLeaveGuard'
import { ShortMarkdownField, ShortMarkdownView } from './ShortField'
import { shortLength, shortText } from './shortCount'
import type { MarkdownEditorHandle } from './types'

/**
 * A short text that is read where it is and edited in place (PFI-106): the shared Renderer for reading, the short form of the
 * Editor for writing, Save and Cancel in the box's own row. The text stays as written when the save fails (the host's
 * `errorText` says why) and when the box is left with Escape while it is changed: only the Cancel button drops it.
 */
export function ShortMarkdownEdit({ value, label, canEdit, maxChars, empty, editLabel, save, errorText }: {
  value: string | null
  label: string
  canEdit: boolean
  maxChars: number
  /** What is shown for no text, when the person may edit. */
  empty?: string
  /** The Edit button's name ("Edit description"); "Edit" when not given. */
  editLabel?: string
  /** The host's write; the text is trimmed as the server trims it (`shortText`), and an empty text is `null`. */
  save: (next: string | null) => Promise<void>
  errorText: (caught: unknown) => string
}) {
  const { t } = useI18n()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const field = useRef<MarkdownEditorHandle>(null)
  const root = useRef<HTMLDivElement>(null)
  const current = value ?? ''
  const changed = shortText(draft) !== shortText(current)
  const tooLong = shortLength(draft) > maxChars

  function open() {
    setDraft(current)
    setError(null)
    setEditing(true)
  }
  function close() {
    setEditing(false)
    setError(null)
    requestAnimationFrame(() => root.current?.querySelector<HTMLButtonElement>('[data-short-edit]')?.focus())
  }
  async function submit() {
    if (busy || !changed || tooLong) return
    setBusy(true)
    setError(null)
    try {
      await save(shortText(draft) === '' ? null : shortText(draft))
      close()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  if (!editing) {
    return (
      <div ref={root} className="short-markdown-edit">
        {value ? <ShortMarkdownView source={value} /> : canEdit && empty ? <p className="hint">{empty}</p> : null}
        {canEdit ? <Button data-short-edit="" type="button" variant="secondary" onClick={open}>{editLabel ?? t('mdEditor.shortEdit')}</Button> : null}
      </div>
    )
  }
  return (
    <div ref={root} className="short-markdown-edit is-editing">
      <ShortLeaveGuard active={changed} />
      <ShortMarkdownField
        ref={field}
        autoFocus
        label={label}
        value={draft}
        onChange={setDraft}
        maxChars={maxChars}
        disabled={busy}
        onSubmit={() => void submit()}
        onCancel={() => { if (!changed) close() }}
        send={(
          <>
            <Button type="button" onClick={() => void submit()} disabled={busy || !changed || tooLong}>{t('mdEditor.shortSave')}</Button>
            <Button type="button" variant="secondary" onClick={close} disabled={busy}>{t('mdEditor.shortCancel')}</Button>
          </>
        )}
      />
      {error ? <p className="field-error" role="alert">{error}</p> : null}
    </div>
  )
}
