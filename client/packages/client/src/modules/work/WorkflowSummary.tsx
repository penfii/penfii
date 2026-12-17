import { useQuery } from '@tanstack/react-query'
import { Link, useLocation, useParams } from 'react-router'
import type { ProjectBoard } from '@penfii/contracts'
import { Badge } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../queries'
import { ticketCounts } from './workflowStates'

/**
 * What the Board's Workflow button shows (PFI-126): the mode, the States in order with their meaning, ticket count and the
 * start State, and how many transitions there are. Nothing is edited here; the link opens the editor, which an admin enters
 * to edit and anyone else to read, and which returns to this Board context.
 */
export function WorkflowSummary({ projectId, board, onNavigate }: { projectId: string; board: ProjectBoard; onNavigate: () => void }) {
  const { t } = useI18n()
  const { workspaceId } = useParams()
  const location = useLocation()
  const definition = useQuery(queries.projectWorkflow(projectId))
  const counts = ticketCounts(board)
  const states = [...board.states].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
  return (
    <div className="board-settings workflow-summary">
      <p className="hint">{t('workflow.lead')}</p>
      {definition.data ? (
        <p className="workflow-summary-facts">
          <span>{t('wfe.summary.mode')}: <strong>{t(`wfe.mode.${definition.data.mode}`)}</strong></span>
          <span> · {t('wfe.summary.transitions', { count: String(definition.data.transitions.length) })}</span>
        </p>
      ) : null}
      <ul className="planning-list workflow-list" aria-label={t('wfe.summary.states')}>
        {states.map((state) => (
          <li key={state.id} className="planning-item workflow-item" data-state-id={state.id}>
            <div className="planning-item-main">
              <strong>{state.name}</strong>
              <Badge tone="neutral">{t(`workflow.category.${state.category}` as MessageKey)}</Badge>
              <small>{t('workflow.count', { count: String(counts.get(state.id) ?? 0) })}</small>
              {state.isInitial ? <Badge tone="accent">{t('workflow.initial')}</Badge> : null}
            </div>
          </li>
        ))}
      </ul>
      {workspaceId ? (
        <Link className="btn btn-secondary wfe-open" to={`/w/${workspaceId}/projects/${projectId}/workflow`} state={{ returnTo: `${location.pathname}${location.search}` }} onClick={onNavigate}>
          {board.canManageWorkflow ? t('wfe.summary.edit') : t('wfe.summary.view')} <span aria-hidden="true">→</span>
        </Link>
      ) : null}
    </div>
  )
}
