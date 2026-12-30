import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { notify } from '../../design/notices'
import { useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * "Clear history": one confirmation for the Recent visits page and the personal setting. Resolves true when the history was
 * cleared; a failure is said in a notice and leaves every record where it was (the server clears them in one step).
 */
export function useClearVisits(workspaceId: string) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { confirm, dialog } = useConfirm()
  async function clear(): Promise<boolean> {
    const ok = await confirm({ title: t('recent.clearTitle'), body: t('recent.clearBody'), confirmLabel: t('recent.clearConfirm') })
    if (!ok) return false
    try {
      await api.clearRecentVisits(workspaceId)
    } catch (error) {
      notify({ kind: 'error', message: t(noAnswer(error) ? 'lost.done' : 'recent.clearFailed') })
      return false
    } finally {
      void queryClient.invalidateQueries({ queryKey: queryKeys.all.recentVisits(workspaceId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.recentVisitSettings(workspaceId) })
    }
    notify({ kind: 'success', message: t('recent.cleared') })
    return true
  }
  return { clear, dialog }
}
