import { StateMenu } from './StateMenu'
import { Fragment, useId, useState, type ReactNode } from 'react'
import { newIdempotencyKey } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import { AssigneeField, DueDateField, LabelField, MilestoneField, PriorityField, PropRow, RequesterField, SprintField, TypeField } from './fields'
import { EstimateRow } from './PlanFields'
import { formatEstimate } from './planValues'
import { useFieldLayout } from './fieldLayout'
import type { ProjectContext } from './projectContext'
import type { TicketPatch } from './useTicketEditor'

/** Shown up front: what a person changes most. The rest is one click away under More properties (L24). */
const CORE = new Set(['status', 'assignee', 'priority', 'dueOn'])

/**
 * The fields a person changes most, one click each. Each change is saved as it is made.
 *
 * Opening a ticket must show what it is about (L24): in a panel that stacks its columns, the four fields people change
 * most stay up front and the rest (with `extra`: watchers, planning, schedule) folds under More properties, whose
 * button names the values set there. Where the panel has a side column nothing folds (CSS). The folded part follows
 * the button in the page, so the keyboard meets everything where the eye does.
 */
export function TicketProperties({
  ticket,
  ctx,
  canEdit,
  busy,
  onSave,
  onStatus,
  extra,
  frozen,
}: {
  ticket: Ticket
  ctx: ProjectContext
  canEdit: boolean
  busy: boolean
  onSave: (patch: TicketPatch, revisionNo?: number) => void
  onStatus: (statusId: string) => void
  extra?: ReactNode
  /** The Project is archived: the pickers are shown as the values they hold (PFI-178). */
  frozen?: boolean
}) {
  const { t } = useI18n()
  const disabled = !canEdit || busy
  const current = ctx.board.states.find((state) => state.id === ticket.statusId)
  const layout = useFieldLayout(ticket.workspaceId)
  const id = useId()
  const [open, setOpen] = useState(false)
  const rows = [
    { key: 'status', node: (
      <PropRow label={t('work.field.status')}>
        {/* The same State menu as the panel's head, the List and the Table: saved only when chosen (X2-08). */}
        <StateMenu
          ticket={{ id: ticket.id, key: ticket.key, projectId: ticket.projectId, statusId: ticket.statusId, hierarchyKind: ticket.hierarchyKind, ticketType: ticket.ticketType, stateName: current?.name ?? '', stateCategory: current?.category ?? 'NOT_STARTED' }}
          known={ctx.board.states}
          disabled={!canEdit}
          name={`${t('work.field.status')}: ${current?.name ?? ''}`}
          onPick={(statusId) => { if (!busy) onStatus(statusId) }}
        />
      </PropRow>
    ) },
    { key: 'creator', node: <PropRow label={t('work.field.creator')}><span>{ticket.creatorName ?? ''}</span></PropRow> },
    { key: 'requester', node: (
      <PropRow label={t('work.field.requester')}>
        <RequesterField value={ticket.requesterId ?? null} fallbackName={ticket.requesterName} members={ctx.members} disabled={disabled} frozen={frozen} describedBy={`${id}-requester`} onChange={(requesterId) => onSave({ requesterId })} />
        <p className="field-hint prop-hint" id={`${id}-requester`}>{t('work.requester.hint')}</p>
      </PropRow>
    ) },
    { key: 'assignee', node: (
      <PropRow label={t('work.field.assignee')}>
        <AssigneeField value={ticket.assigneeId} fallbackName={ticket.assigneeName} members={ctx.members} disabled={disabled} frozen={frozen} onChange={(assigneeId) => onSave({ assigneeId })} />
      </PropRow>
    ) },
    { key: 'priority', node: (
      <PropRow label={t('work.field.priority')}>
        <PriorityField value={ticket.priority} disabled={disabled} frozen={frozen} onChange={(priority) => onSave({ priority })} />
      </PropRow>
    ) },
    { key: 'dueOn', node: (
      <PropRow label={t('work.field.dueOn')}>
        <DueDateField value={ticket.dueOn} disabled={disabled} describedBy={`${id}-due`} onChange={(dueOn) => onSave({ dueOn })} />
        <p className="field-hint prop-hint" id={`${id}-due`}>{t('work.due.hint')}</p>
      </PropRow>
    ) },
    { key: 'estimate', node: <EstimateRow ticket={ticket} unit={ctx.board.estimateUnit ?? 'NONE'} disabled={disabled} onSave={onSave} /> },
    { key: 'type', node: (
      <PropRow label={t('work.field.type')}>
        <TypeField value={ticket.ticketType?.id ?? null} types={ctx.types} disabled={disabled} frozen={frozen} onChange={(typeId) => onSave({ typeId })} />
      </PropRow>
    ) },
    { key: 'labels', node: (
      <PropRow label={t('work.field.labels')}>
        <LabelField
          projectId={ticket.projectId}
          labels={ctx.labels}
          selected={ticket.labels.map((label) => label.id)}
          disabled={disabled}
          canCreate={canEdit}
          onChange={(labelIds) => onSave({ labelIds })}
        />
      </PropRow>
    ) },
  ]
  const sorted = layout.sort(rows)
  const core = sorted.filter((row) => CORE.has(row.key))
  const rest = sorted.filter((row) => !CORE.has(row.key))
  const shownKeys = new Set(rest.map((row) => row.key))
  // What the folded part holds, so a value set there is still seen without opening it.
  const held = [
    shownKeys.has('type') && ticket.ticketType ? `${t('work.field.type')} ${ticket.ticketType.name}` : null,
    shownKeys.has('labels') && ticket.labels.length > 0 ? `${t('work.field.labels')} ${String(ticket.labels.length)}` : null,
    shownKeys.has('requester') && ticket.requesterName ? `${t('work.field.requester')} ${ticket.requesterName}` : null,
    shownKeys.has('estimate') && ticket.estimate ? `${t('work.field.estimate')} ${formatEstimate(ticket.estimate)}` : null,
  ].filter((text): text is string => text !== null)
  return (
    <>
      <div className="prop-grid prop-core">
        {core.map((row) => <Fragment key={row.key}>{row.node}</Fragment>)}
      </div>
      <button type="button" className="props-more-toggle" aria-expanded={open} aria-controls={`${id}-more`} onClick={() => setOpen((value) => !value)}>
        <span>{t(open ? 'work.panel.lessProps' : 'work.create.more')}</span>
        {!open && held.length > 0 ? <span className="props-more-held">{held.join(' · ')}</span> : null}
      </button>
      <div id={`${id}-more`} className={open ? 'props-more open' : 'props-more'}>
        {rest.length > 0 ? <div className="prop-grid">{rest.map((row) => <Fragment key={row.key}>{row.node}</Fragment>)}</div> : null}
        {extra}
      </div>
    </>
  )
}

/** Sprint and Milestone of a Ticket: Project planning, kept apart from the Ticket's own properties. */
export function TicketPlanning({
  ticket,
  ctx,
  canEdit,
  busy,
  onPlan,
}: {
  ticket: Ticket
  ctx: ProjectContext
  canEdit: boolean
  busy: boolean
  onPlan: (action: () => Promise<Ticket>) => void
}) {
  const { t } = useI18n()
  const disabled = !canEdit || busy
  const layout = useFieldLayout(ticket.workspaceId)
  if (!layout.shown('sprint') && !layout.shown('milestones')) return null
  return (
    <section className="ticket-section planning">
      <h3>{t('work.planning.title')}</h3>
      <div className="prop-grid">
      {layout.shown('sprint') ? (
        <PropRow label={t('work.field.sprint')}>
          <SprintField ticket={ticket} ctx={ctx} disabled={disabled} onChange={(sprintId) => onPlan(() => api.assignSprint(ticket.id, sprintId, newIdempotencyKey()))} />
        </PropRow>
      ) : null}
      {layout.shown('milestones') ? (
        <PropRow label={t('work.field.milestones')}>
          <MilestoneField
            ticket={ticket}
            ctx={ctx}
            disabled={disabled}
            onChange={(ids) => onPlan(() => api.setTicketMilestones(ticket.id, ids, newIdempotencyKey()))}
          />
        </PropRow>
      ) : null}
      </div>
    </section>
  )
}
