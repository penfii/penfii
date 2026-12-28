import { useQuery } from '@tanstack/react-query'
import type { WorkflowState } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { Popover } from './Popover'
import type { WorkTicket } from './viewModel'
import { queries } from '../../data/queries'
import { useStateGate } from './statePaths'
import { QueryError } from '../../ui/QueryError'

/** What the menu needs of a Ticket: a row of the List or Table, or the Ticket open in the panel. */
type StateTicket = Pick<WorkTicket, 'id' | 'key' | 'projectId' | 'statusId' | 'stateName' | 'stateCategory' | 'hierarchyKind' | 'ticketType'>

/**
 * Changes a Ticket's State from a list, a table or the Ticket panel: nothing is saved until a State is chosen (X2-08). The choices are the States of the Ticket's own
 * Project, so a wider scope never offers a State the Ticket cannot have. They load when the menu
 * opens (or come from `known` when the Project's States are already on the page).
 */
export function StateMenu({ ticket, known, disabled, name, onPick }: { ticket: StateTicket; known?: WorkflowState[]; disabled: boolean; name?: string; onPick: (stateId: string) => void }) {
  const { t } = useI18n()
  if (disabled) {
    return <span className={`state-chip state-${ticket.stateCategory.toLowerCase()}`}>{ticket.stateName}</span>
  }
  return (
    <Popover float label={ticket.stateName} name={name} className={`state-chip state-${ticket.stateCategory.toLowerCase()} state-trigger`}>
      {(close) => (
        <StateChoices
          ticket={ticket}
          known={known}
          onPick={(id) => {
            close()
            onPick(id)
          }}
          title={t('work.state.change', { key: ticket.key })}
        />
      )}
    </Popover>
  )
}

function StateChoices({ ticket, known, title, onPick }: { ticket: StateTicket; known?: WorkflowState[]; title: string; onPick: (id: string) => void }) {
  const { t } = useI18n()
  const projectId = ticket.projectId
  const currentId = ticket.statusId
  const gate = useStateGate(projectId)
  const query = useQuery({ ...queries.projectWorkflow(projectId), enabled: !known, staleTime: 30_000 })
  const states = known ?? query.data?.states ?? []
  if (!known && query.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (!known && query.isError) return <QueryError query={query} message={t('work.state.loadError')} compact />
  return (
    <div className="state-choices" role="group" aria-label={title}>
      {[...states]
        .sort((a, b) => a.position - b.position)
        .map((state) => {
          const blocked = gate(ticket, state.id)
          return (
            <button key={state.id} type="button" className={state.id === currentId ? 'state-choice on' : 'state-choice'} aria-pressed={state.id === currentId} disabled={state.id === currentId || blocked !== null} onClick={() => onPick(state.id)}>
              <span className={`state-dot state-${state.category.toLowerCase()}`} aria-hidden="true" />
              {state.name}
              {blocked ? <small className="state-choice-why">{blocked}</small> : null}
            </button>
          )
        })}
    </div>
  )
}
