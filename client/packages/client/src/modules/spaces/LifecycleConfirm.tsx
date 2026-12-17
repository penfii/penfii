import type { ReactNode } from 'react'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import './lifecycle.css'

/** One thing the confirmation says will change (or not), with the line that explains it. */
export type ImpactItem = { key: string; title: ReactNode; hint?: ReactNode }

/**
 * The confirmation before a Project or a channel is archived or moved to the trash: what changes, then Cancel and the action.
 * The first focus is Cancel, the red button is only for the trash, and while the command runs the buttons are held and the
 * label says so. On a phone it is a sheet from below (the Dialog's own presentation), with the touch targets of any button.
 * A failure stays inside the dialog (`error`), so the person sees the screen unchanged.
 */
export function LifecycleConfirm({
  open,
  title,
  lead,
  items,
  notes = [],
  confirmLabel,
  busyLabel,
  tone,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  lead: string
  items: ImpactItem[]
  notes?: string[]
  confirmLabel: string
  busyLabel: string
  tone: 'primary' | 'danger'
  busy: boolean
  error: ReactNode
  onConfirm: () => void
  onCancel: () => void
}) {
  const { t } = useI18n()
  return (
    <Dialog open={open} title={title} onClose={() => { if (!busy) onCancel() }} size="md">
      <div className="life-confirm">
        <p className="confirm-body">{lead}</p>
        <ul className="life-impact">
          {items.map((item) => (
            <li key={item.key}>
              <strong>{item.title}</strong>
              {item.hint ? <small>{item.hint}</small> : null}
            </li>
          ))}
        </ul>
        {notes.map((note) => <p key={note} className="hint life-confirm-note">{note}</p>)}
        <div aria-live="polite">{error ? <p className="board-error" role="alert">{error}</p> : null}</div>
        <div className="dialog-actions life-confirm-actions">
          <Button type="button" variant="secondary" data-autofocus disabled={busy} onClick={onCancel}>{t('life.cancel')}</Button>
          <Button type="button" variant={tone === 'danger' ? 'danger' : 'primary'} disabled={busy} aria-busy={busy || undefined} onClick={onConfirm}>
            {busy ? busyLabel : confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}
