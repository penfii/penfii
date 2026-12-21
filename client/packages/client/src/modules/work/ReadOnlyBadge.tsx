import { useI18n } from '../../i18n/I18nProvider'

/** The read-only state of a settings card of an archived Project (PFI-178). It follows the card's heading, so the heading keeps its name. */
export function ReadOnlyBadge({ readOnly }: { readOnly: boolean }) {
  const { t } = useI18n()
  return readOnly ? <span className="state-chip life-readonly">{t('life.readOnly')}</span> : null
}
