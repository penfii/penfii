import { useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'
import { useI18n } from '../../i18n/I18nProvider'
import { pathAllowed, type PathTicket } from './workflowEditorModel'

/** Why `ticket` cannot move to the State `to` (null: it may, or the Workflow is not known yet). */
export type StateGate = (ticket: PathTicket & { stateName?: string }, to: string) => string | null

/**
 * The States a picker shows disabled, with the reason (M43): a status change the Workflow does not allow is not offered
 * as a choice. Until the Project's Workflow has loaded every choice stays open, and the server still decides each change.
 */
export function useStateGate(projectId: string | null | undefined): StateGate {
  const { t } = useI18n()
  const workflow = useQuery({ ...queries.projectWorkflow(projectId ?? ''), enabled: Boolean(projectId), staleTime: 30_000 })
  const data = workflow.data
  return (ticket, to) => {
    if (!data || to === ticket.statusId || pathAllowed(data, ticket, to)) return null
    const from = ticket.stateName ?? data.states.find((state) => state.id === ticket.statusId)?.name ?? ''
    return t('transition.noPath', { from })
  }
}
