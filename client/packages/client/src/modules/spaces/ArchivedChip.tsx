import { useI18n } from '../../i18n/I18nProvider'

// Its own file: the side list draws it on the first screen, while the banners (and what they need to change a place) load with the pages.
/** "Archived" as text beside a name (a title, a list row), so the state is never only a colour. */
export function ArchivedChip({ className, label }: { className?: string; label?: string }) {
  const { t } = useI18n()
  return <span className={['life-chip', className].filter(Boolean).join(' ')}>{label ?? t('life.badge.archived')}</span>
}
