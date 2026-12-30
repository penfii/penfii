import { useEffect, useRef, useState } from 'react'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { sessionIsOver } from '../../app/userBoundary'
import { notify } from '../../design/notices'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * Asks before one automatic record is deleted for good (PFI-357). A record somebody else deleted first is `onGone`; any
 * other failure is said here and can be tried again. Without an answer it may be deleted all the same: that is said, and
 * when the next try finds no record, it was.
 */
export function DeleteRecordDialog({ docId, recordId, when, mayDelete, onClose, onDeleted, onGone, onForbidden }: {
  docId: string
  recordId: string
  when: string
  /** The person is still a manager of the page. */
  mayDelete: boolean
  onClose: () => void
  onDeleted: () => void
  onGone: () => void
  onForbidden: () => void
}) {
  const { t } = useI18n()
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const shown = useRef(true)
  const unsure = useRef(false)
  useEffect(() => {
    shown.current = true
    return () => { shown.current = false }
  }, [])

  async function remove() {
    setBusy(true)
    setProblem(null)
    try {
      await api.deleteDocRecord(docId, recordId)
      onDeleted()
    } catch (error) {
      const status = isApiError(error) ? error.status : 0
      if (status === 404 && unsure.current) return onDeleted()
      if (status === 404 && shown.current) return onGone()
      if (status === 403) onForbidden()
      if (status === 0 || status === 408 || status >= 500) unsure.current = true
      const message = t(status === 403 ? 'docs.history.deleteForbidden' : status === 404 ? 'docs.history.recordMissing' : unsure.current ? 'docs.history.deleteUnknown' : 'docs.history.deleteError')
      if (!shown.current) {
        // Left meanwhile: what became of it is still told, and not when the session is over.
        if (!sessionIsOver()) notify({ kind: 'error', message })
        return
      }
      setBusy(false)
      setProblem(message)
    }
  }

  const forbidden = mayDelete ? null : t('docs.history.deleteForbidden')
  return (
    <Dialog open title={t('docs.history.deleteTitle')} onClose={() => { if (!busy) onClose() }}>
      <p className="confirm-body">{t('docs.history.deleteBody', { when })}</p>
      <p className="confirm-body hint">{t('docs.history.deleteStays')}</p>
      <div className="dialog-actions">
        {problem && problem !== forbidden ? <p role="alert" className="form-error">{problem}</p> : null}
        {forbidden ? <p role="alert" className="form-error">{forbidden}</p> : null}
        <Button variant="secondary" data-autofocus disabled={busy} onClick={onClose}>{t('docs.cancel')}</Button>
        <Button variant="danger" disabled={busy || !mayDelete} onClick={() => void remove()}>
          {t(busy ? 'docs.history.deleting' : problem ? 'docs.history.retry' : 'docs.history.delete')}
        </Button>
      </div>
    </Dialog>
  )
}
