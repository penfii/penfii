import { useEffect, useRef } from 'react'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * Where the browser refused to copy a message's link (PFI-158, 05-02): the whole address in a read-only box, selected, so
 * it can be copied by hand. Closing it is the caller's business, which also puts the focus back on the message's actions.
 */
export function MessageLinkDialog({ link, onClose }: { link: string; onClose: () => void }) {
  const { t } = useI18n()
  const field = useRef<HTMLInputElement>(null)
  // After the dialog has opened (its own effect, which runs first, moves the focus to the first control).
  useEffect(() => {
    field.current?.focus()
    field.current?.select()
  }, [])
  return (
    <Dialog open title={t('message.linkDialog.title')} onClose={onClose}>
      <p className="hint">{t('message.linkDialog.hint')}</p>
      <input
        ref={field}
        className="message-link-field"
        readOnly
        value={link}
        aria-label={t('message.linkDialog.title')}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className="dialog-actions">
        <Button type="button" variant="secondary" onClick={onClose}>{t('copy.fallback.close')}</Button>
      </div>
    </Dialog>
  )
}
