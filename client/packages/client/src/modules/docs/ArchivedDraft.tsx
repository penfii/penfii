import { useRef, useState } from 'react'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { writeClipboard } from '../../ui/clipboard'

/** A comment that was being written when its Project was archived: read only, to be copied. It stays in the draft. */
export function ArchivedDraft({ text, trashed = false }: { text: string; trashed?: boolean }) {
  const { t } = useI18n()
  const field = useRef<HTMLTextAreaElement>(null)
  const [copied, setCopied] = useState(false)
  async function copy() {
    const done = await writeClipboard(text)
    setCopied(done)
    // Refused: the text is selected, to be copied by hand.
    if (!done) field.current?.select()
  }
  return (
    <div className="kept-edit kept-edit-readonly" role="group" aria-label={t('mdEditor.kept.yourComment')}>
      <p className="hint">{t(trashed ? 'docs.comments.trashedDraft' : 'docs.comments.archivedDraft')}</p>
      <textarea ref={field} readOnly aria-label={t('mdEditor.kept.yourComment')} rows={Math.min(8, Math.max(2, text.split('\n').length))} value={text} />
      <div className="kept-edit-actions">
        <Button type="button" variant="secondary" onClick={() => void copy()}><span aria-live="polite">{t(copied ? 'mdEditor.kept.copied' : 'mdEditor.kept.copy')}</span></Button>
      </div>
    </div>
  )
}
