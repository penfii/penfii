import { useState } from 'react'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { dropKeptEdit, readKeptEdit, type KeptEdit } from '../../app/keptEdit'

/**
 * "저장하지 않은 수정이 있습니다" (C-5, M63): shown where an edit box would open, when this tab kept an edit that was never saved
 * or cancelled (a reload, a closed panel). Continue opens the box with that text and the revision it started from; Discard says
 * what it drops. Nothing is dropped without one of the two.
 */
export function KeptEditOffer({ base, onContinue }: { base: string | null; onContinue: (edit: KeptEdit) => void }) {
  const { t } = useI18n()
  // Read again when the key changes: the person may be known only after the first draw.
  const [state, setState] = useState(() => ({ base, kept: readKeptEdit(base) }))
  if (state.base !== base) setState({ base, kept: readKeptEdit(base) })
  const kept = state.base === base ? state.kept : readKeptEdit(base)
  if (!base || !kept) return null
  return (
    <div className="kept-edit" role="group" aria-label={t('mdEditor.kept.title')} data-kept-edit={base}>
      <p>{t('mdEditor.kept.title')}</p>
      <div className="kept-edit-actions">
        <Button type="button" variant="secondary" onClick={() => onContinue(kept)}>{t('mdEditor.kept.continue')}</Button>
        <Button type="button" variant="ghost" onClick={() => { dropKeptEdit(base); setState({ base, kept: null }) }}>{t('mdEditor.kept.discard')}</Button>
      </div>
    </div>
  )
}
