import { useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/** A place holds one message that is not sent; one the person has not had in front of them is not dropped without asking. */
export function useReplaceQuestion() {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const confirmReplace = (unsent: string) => confirm({
    title: t('message.replaceTitle'), body: t('message.replaceBody'), detail: unsent, confirmLabel: t('message.replaceConfirm'),
  })
  return { confirmReplace, dialog }
}
