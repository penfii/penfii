import { Button } from './ui'
import { useI18n } from '../i18n/I18nProvider'

/**
 * What the person typed and what is saved now, side by side, after somebody else saved first. Neither is applied until
 * they choose.
 */
export function ConflictNote({ items, onLatest, onMine }: {
  items: { key: string; label?: string; mine: string; latest: string }[]
  onLatest: () => void
  onMine: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="field-conflict" role="group" aria-label={t('profile.conflict.title')}>
      <strong>{t('profile.conflict.title')}</strong>
      {items.map((item) => (
        <dl key={item.key} aria-label={item.label}>
          {item.label ? <div><dt>{item.label}</dt></div> : null}
          <div><dt>{t('profile.conflict.mine')}</dt><dd>{item.mine || t('profile.conflict.empty')}</dd></div>
          <div><dt>{t('profile.conflict.latest')}</dt><dd>{item.latest || t('profile.conflict.empty')}</dd></div>
        </dl>
      ))}
      <span className="row-actions">
        <Button type="button" variant="secondary" onClick={onLatest}>{t('profile.conflict.useLatest')}</Button>
        <Button type="button" variant="ghost" onClick={onMine}>{t('profile.conflict.keepMine')}</Button>
      </span>
    </div>
  )
}
