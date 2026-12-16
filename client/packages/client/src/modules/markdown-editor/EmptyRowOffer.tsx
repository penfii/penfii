import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * A suggestion, never a gate (PFI-109): the row the add-row tool wrote at the end of a table is still empty. It stays under the writing
 * box while that is true; Save and Cancel do not wait for it. Keep drops the offer for this edit; Delete takes that one line out as an
 * ordinary edit (the browser's Undo works), and then says so with an Undo that puts the line back.
 */
export function EmptyRowOffer({ removed, onKeep, onDelete, onUndo }: { removed: boolean; onKeep: () => void; onDelete: () => void; onUndo: () => void }) {
  const { t } = useI18n()
  if (removed) {
    return (
      <div className="md-row-offer" role="group" aria-label={t('mdEditor.emptyRow.deleted')} data-empty-row-offer="deleted">
        <p>{t('mdEditor.emptyRow.deleted')}</p>
        <div className="md-row-offer-actions">
          <Button type="button" variant="secondary" onClick={onUndo}>{t('mdEditor.emptyRow.undo')}</Button>
        </div>
      </div>
    )
  }
  return (
    <div className="md-row-offer" role="group" aria-label={t('mdEditor.emptyRow.title')} data-empty-row-offer="empty">
      <p><strong>{t('mdEditor.emptyRow.title')}</strong> {t('mdEditor.emptyRow.hint')}</p>
      <div className="md-row-offer-actions">
        <Button type="button" variant="secondary" onClick={onKeep}>{t('mdEditor.emptyRow.keep')}</Button>
        <Button type="button" onClick={onDelete}>{t('mdEditor.emptyRow.delete')}</Button>
      </div>
    </div>
  )
}
