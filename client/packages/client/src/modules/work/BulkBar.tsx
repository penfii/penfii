import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { BulkChange, BulkItemResult, BulkResult } from '@penfii/contracts'
import { Button, useConfirm } from '../../design/ui'
import { BULK_REQUEST_LIMIT, answerLost, archivePlan, runBulkChange, runLifecycle } from './bulkLifecycle'
import { ArchiveExcluded, announceArchived } from './archiveFeedback'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { PRIORITIES } from './ticketModel'
import type { WorkTicket } from './viewModel'
import { useStateGate } from './statePaths'
import { queries } from '../../data/queries'
import { noAnswer } from '../../ui/lostAnswer'

export type Field = 'STATUS' | 'ASSIGNEE' | 'PRIORITY' | 'ADD_LABELS' | 'REMOVE_LABELS' | 'SPRINT' | 'ADD_MILESTONES' | 'REMOVE_MILESTONES'

/** Fields that mean something only inside one Project (a State, a Sprint, a label...). */
export const BULK_FIELDS: Field[] = ['STATUS', 'ASSIGNEE', 'PRIORITY', 'ADD_LABELS', 'REMOVE_LABELS', 'SPRINT', 'ADD_MILESTONES', 'REMOVE_MILESTONES']

const ONE_PROJECT: Field[] = ['STATUS', 'ADD_LABELS', 'REMOVE_LABELS', 'SPRINT', 'ADD_MILESTONES', 'REMOVE_MILESTONES']

export function failureKey(item: BulkItemResult): MessageKey | null {
  switch (item.code) {
    case 'dependency_blocked':
      return 'work.move.blocked'
    case 'unfinished_subtasks':
      return 'work.move.unfinished'
    case 'forbidden':
      return 'bulk.fail.forbidden'
    case 'transition_not_allowed':
    case 'transition_forbidden':
    case 'transition_input_required':
    case 'transition_selection_required':
    case 'transition_selection_invalid':
    case 'transition_validation_failed':
      return `bulk.fail.${item.code}`
    case 'not_found':
      return 'bulk.fail.notFound'
    case 'version_conflict':
      return 'bulk.fail.conflict'
    case 'open_children':
      return 'bulk.fail.open_children'
    case 'not_finished':
      return 'bulk.fail.not_finished'
    case 'ticket_trashed':
      return 'bulk.fail.ticket_trashed'
    case 'no_answer':
      return 'lost.done'
    case 'not_processed':
      return 'bulk.lifecycle.notProcessed'
    case null:
    default:
      return null
  }
}

/** "12 selected", and how many of them the View does not show. */
export function selectedText(t: ReturnType<typeof useI18n>['t'], locale: string, count: number, hidden: number): string {
  const values = { count: count.toLocaleString(locale), hidden: hidden.toLocaleString(locale) }
  return hidden > 0 ? t('bulk.selectedHidden', values) : t('bulk.selected', values)
}

/** The choice of one change for the chosen Tickets and its request; the desktop bar and the phone sheet both use it. */
const PICK = '__pick__'

export function useBulkForm(workspaceId: string, selected: WorkTicket[], onResult: (result: BulkResult | null) => void) {
  const { t } = useI18n()
  const projectIds = [...new Set(selected.map((ticket) => ticket.projectId))]
  const single = projectIds.length === 1 ? projectIds[0] : null
  const first = projectIds[0] ?? null
  const [field, setField] = useState<Field>('PRIORITY')
  const [value, setValue] = useState('')
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const bulk = useMutation({
    mutationFn: (body: BulkChange) => {
      const ids = selected.map((ticket) => ticket.id)
      if (ids.length > BULK_REQUEST_LIMIT) setProgress({ done: 0, total: ids.length })
      return runBulkChange(workspaceId, ids, body, (done) => setProgress((current) => (current ? { done, total: current.total } : null)))
    },
    onSettled: () => setProgress(null),
    onSuccess: (outcome) => onResult(outcome),
  })

  const workflow = useQuery({ ...queries.projectWorkflow(single ?? ''), enabled: single !== null && field === 'STATUS' })
  const labels = useQuery({ ...queries.projectLabels(single ?? ''), enabled: single !== null && (field === 'ADD_LABELS' || field === 'REMOVE_LABELS') })
  const planning = useQuery({ ...queries.projectPlanning(single ?? ''), enabled: single !== null && (field === 'SPRINT' || field.endsWith('MILESTONES')) })
  const members = useQuery({ ...queries.projectMembers(first ?? ''), enabled: first !== null && field === 'ASSIGNEE' })

  const locked = single === null && ONE_PROJECT.includes(field)
  const gate = useStateGate(field === 'STATUS' ? single : null)
  const options: Array<{ value: string; label: string; blocked?: string }> =
    field === 'STATUS'
      ? (workflow.data?.states ?? []).map((state) => {
          // A State none of the chosen Tickets can move to is shown disabled (M43); one some can is kept, and the result
          // names the Tickets that could not move.
          const open = selected.some((ticket) => ticket.statusId === state.id || gate(ticket, state.id) === null)
          return { value: state.id, label: state.name, ...(open ? {} : { blocked: t('transition.noPathAny') }) }
        })
      : field === 'ASSIGNEE'
        ? [{ value: '', label: t('bulk.value.unassign') }, ...(members.data ?? []).map((member) => ({ value: member.userId, label: member.displayName }))]
        : field === 'PRIORITY'
          ? [{ value: '', label: t('bulk.value.noPriority') }, ...PRIORITIES.map((priority) => ({ value: priority, label: t(`work.priority.${priority}`) }))]
          : field === 'ADD_LABELS' || field === 'REMOVE_LABELS'
            ? (labels.data ?? []).map((label) => ({ value: label.id, label: label.name }))
            : field === 'SPRINT'
              ? [
                  { value: '', label: t('bulk.value.backlog') },
                  ...(planning.data?.sprints ?? []).filter((sprint) => sprint.state === 'PLANNED' || sprint.state === 'ACTIVE').map((sprint) => ({ value: sprint.id, label: sprint.name })),
                ]
              : (planning.data?.milestones ?? []).map((milestone) => ({ value: milestone.id, label: milestone.name }))
  // "No assignee", "no priority" and "backlog" are real choices with an empty value.
  const needsValue = !['ASSIGNEE', 'PRIORITY', 'SPRINT'].includes(field)
  const ready = !locked && selected.length > 0 && (!needsValue || value !== '')

  function change(): BulkChange {
    switch (field) {
      case 'STATUS':
        return { type: 'STATUS', statusId: value }
      case 'ASSIGNEE':
        return { type: 'ASSIGNEE', assigneeId: value || null }
      case 'PRIORITY':
        return { type: 'PRIORITY', priority: value || null }
      case 'SPRINT':
        return { type: 'SPRINT', sprintId: value || null }
      case 'ADD_LABELS':
      case 'REMOVE_LABELS':
        return { type: field, labelIds: [value] }
      case 'ADD_MILESTONES':
      case 'REMOVE_MILESTONES':
        return { type: field, milestoneIds: [value] }
    }
  }

  function apply() {
    if (!ready || bulk.isPending) return
    onResult(null)
    bulk.mutate(change())
  }

  return { field, setField, value, setValue, options, locked, needsValue, ready, apply, bulk, progress }
}

/**
 * The Archive of the chosen Tickets from a Table or a phone's select mode: the count that can really be archived (with
 * the reasons for the rest), a question first, one result for all of them, and an Undo that takes them out again.
 */
export function useArchiveAction({
  workspaceId,
  selected,
  canArchive,
  onResult,
  onRefresh,
}: {
  workspaceId: string
  selected: WorkTicket[]
  canArchive: (projectId: string) => boolean
  onResult: (result: BulkResult | null) => void
  onRefresh: () => void
}) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [archiving, setArchiving] = useState<{ done: number; total: number } | null>(null)
  const plan = archivePlan(selected.map((ticket) => ({ ...ticket, finished: ticket.stateCategory === 'DONE' || ticket.stateCategory === 'CANCELED' })), canArchive)

  async function archive() {
    if (archiving || plan.ids.length === 0) return
    if (!(await confirm({ title: t('bulk.lifecycle.archiveConfirmTitle'), body: t('bulk.lifecycle.archiveConfirm', { count: plan.ids.length }), confirmLabel: t('bulk.lifecycle.archive') }))) return
    onResult(null)
    setArchiving({ done: 0, total: plan.ids.length })
    const outcome = await runLifecycle(workspaceId, 'ARCHIVE', plan.ids, (done) => setArchiving({ done, total: plan.ids.length }))
    setArchiving(null)
    onResult(outcome)
    announceArchived(t, outcome, onRefresh)
  }
  return { plan, archive, archiving, dialog }
}

/**
 * One change for the Tickets chosen in a Table. Every Ticket goes through the same command a
 * single edit uses, so a Ticket that may not take the change is refused with its own reason while
 * the others still change; the result is never summed into a plain "done".
 */
export function BulkBar({
  workspaceId,
  selected,
  result,
  names,
  onClear,
  onResult,
  canArchive,
  scope,
  onRefresh,
  hidden = 0,
}: {
  workspaceId: string
  selected: WorkTicket[]
  /** How many of the chosen are not among what the View shows. */
  hidden?: number
  /** Whether the person administers a Project (the Archive of its Tickets needs it); the server still decides. */
  canArchive: (projectId: string) => boolean
  /** One line on what the choice covers. */
  scope: string
  /** Reloads the Tickets after an Archive was taken back with Undo (and drops the result that no longer holds). */
  onRefresh: () => void
  /** The last result stays on screen after the selection is gone, so a full success is still reported. */
  result: BulkResult | null
  /** Key and title of every Ticket the result may mention. */
  names: Map<string, { key: string; title: string }>
  onClear: () => void
  /** Called with the result, so the page can refresh and keep the failed Tickets selected. */
  onResult: (result: BulkResult | null) => void
}) {
  const { t, locale } = useI18n()
  const { field, setField, value, setValue, options, locked, ready, apply, bulk, progress } = useBulkForm(workspaceId, selected, onResult)
  const { plan, archive, archiving, dialog } = useArchiveAction({ workspaceId, selected, canArchive, onResult, onRefresh })
  // "No priority", "no assignee" and "backlog" are real changes to every selected Ticket: the value is chosen by the person,
  // never taken from what the list opens on, so one click on Apply cannot clear a field of them all.
  const [chosen, setChosen] = useState(false)
  return (
    <div className="bulk-bar" role="region" aria-label={t('bulk.title')}>
      <div className="bulk-controls">
        <strong>{selected.length > 0 ? selectedText(t, locale, selected.length, hidden) : t('bulk.title')}</strong>
        <label className="view-select">
          <span>{t('bulk.field')}</span>
          <select value={field} onChange={(event) => { setField(event.target.value as Field); setValue(''); setChosen(false) }}>
            {BULK_FIELDS.map((item) => (
              <option key={item} value={item}>{t(`bulk.field.${item}`)}</option>
            ))}
          </select>
        </label>
        <label className="view-select">
          <span>{t('bulk.value')}</span>
          <select value={chosen ? value : PICK} disabled={locked} onChange={(event) => { setValue(event.target.value); setChosen(true) }}>
            <option value={PICK} disabled>{t('bulk.value.pick')}</option>
            {options.map((option) => (
              <option key={option.value} value={option.value} disabled={option.blocked !== undefined}>{option.blocked ? `${option.label} — ${option.blocked}` : option.label}</option>
            ))}
          </select>
        </label>
        <Button type="button" disabled={!ready || !chosen || bulk.isPending || archiving !== null} onClick={apply}>{t('bulk.apply')}</Button>
        <span className="bulk-sep" aria-hidden="true" />
        <Button type="button" variant="secondary" disabled={plan.ids.length === 0 || archiving !== null || bulk.isPending} onClick={() => void archive()}>{t('bulk.lifecycle.archiveCount', { count: plan.ids.length })}</Button>
        <Button type="button" variant="ghost" disabled={archiving !== null} onClick={() => { onClear(); document.querySelector<HTMLElement>('.work-table thead input[type=checkbox]')?.focus() }}>{t('bulk.clear')}</Button>
      </div>
      <ArchiveExcluded plan={plan} count={selected.length} />
      {selected.length > 0 ? <p className="bulk-scope">{scope}</p> : null}
      {archiving ? <p className="hint" role="status">{t('bulk.lifecycle.running', { done: archiving.done, total: archiving.total })}</p> : null}
      {progress ? <p className="hint" role="status">{t('bulk.progress', { done: progress.done.toLocaleString(locale), total: progress.total.toLocaleString(locale) })}</p> : null}
      {dialog}
      {locked && selected.length > 0 ? <small className="field-hint">{t('bulk.oneProject')}</small> : null}
      {bulk.isError ? <p className="board-error" role="alert">{t(noAnswer(bulk.error) ? 'lost.done' : 'bulk.error')}</p> : null}
      <BulkResultView result={result} names={names} />
    </div>
  )
}

/** The outcome of the last change: a count, and a reason for every Ticket that was refused. */
export function BulkResultView({ result, names }: { result: BulkResult | null; names: Map<string, { key: string; title: string }> }) {
  const { t } = useI18n()
  if (!result) return null
  const failed = result.items.filter((item) => !item.ok)
  return (
        <div className={failed.length > 0 ? 'bulk-result has-failures' : 'bulk-result'} role="status">
          <strong>{answerLost(result) ? t('lost.done') : t('bulk.result', { total: result.total, ok: result.succeeded, failed: result.failed })}</strong>
          {failed.length > 0 ? (
            <ul className="bulk-failures">
              {failed.map((item) => {
                const ticket = names.get(item.ticketId)
                const key = failureKey(item)
                return (
                  <li key={item.ticketId}>
                    <small className="ticket-key">{ticket?.key ?? ''}</small> {ticket?.title ?? ''}
                    <span className="bulk-reason"> — {key ? t(key) : (item.message ?? item.code ?? '')}</span>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </div>
  )
}
