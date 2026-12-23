import type { ReactNode } from 'react'
import { Button } from '../design/ui'
import { useI18n } from '../i18n/I18nProvider'
import type { UnsentPart, UnsentText } from '../app/unsent'
import type { MessageKey } from '../i18n/messages'
import { useClipboardCopy } from './clipboard'

const PART_LABEL: Record<UnsentPart, MessageKey> = {
  title: 'accessEnded.part.title',
  description: 'accessEnded.part.description',
  comment: 'accessEnded.part.comment',
  message: 'accessEnded.part.message',
  reply: 'accessEnded.part.reply',
  body: 'accessEnded.part.body',
  name: 'accessEnded.part.name',
  status: 'accessEnded.part.status',
}

/**
 * One rule when access ends while someone is typing (M53): say that access ended and what to do, and show the person's
 * OWN unsent text, read-only with "복사", and nothing else of the object. There is no retry: it could never work.
 * A text marked `kept` also stays in this browser (a Doc or comment draft), so for it the advice is not only "copy it now".
 */
export function AccessEnded({ title, body, texts, children }: { title: string; body: string; texts: Array<Pick<UnsentText, 'part' | 'text'> & { kept?: boolean }>; children?: ReactNode }) {
  const { t } = useI18n()
  const { copy, fallback } = useClipboardCopy()
  const allKept = texts.every((entry) => entry.kept === true)
  return (
    <section className="access-ended" role="alert" aria-labelledby="access-ended-title" data-state="access-ended">
      <h2 id="access-ended-title">{title}</h2>
      <p>{body}</p>
      {texts.length > 0 ? (
        <>
          <p className="hint">{t(allKept ? 'accessEnded.kept' : 'accessEnded.copyNow')}</p>
          {texts.map((entry, index) => {
            const label = t(PART_LABEL[entry.part])
            return (
              <div className="access-ended-text" key={`${entry.part}-${index}`}>
                <label>
                  <span>{label}</span>
                  {entry.kept && !allKept ? <small className="hint">{t('accessEnded.keptOne')}</small> : null}
                  <textarea readOnly rows={Math.min(8, Math.max(2, entry.text.split('\n').length))} value={entry.text} />
                </label>
                <Button type="button" variant="secondary" aria-label={t('accessEnded.copyPart', { part: label })} onClick={() => void copy(entry.text)}>{t('accessEnded.copy')}</Button>
              </div>
            )
          })}
          {fallback}
        </>
      ) : null}
      {children}
    </section>
  )
}
