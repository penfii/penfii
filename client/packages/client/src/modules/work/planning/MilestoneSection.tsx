import { useState, type FormEvent } from 'react'
import { TypedDialog } from '../../../ui/TypedDialog'
import type { Milestone, ProjectPlanning } from '@penfii/contracts'
import { api } from '../../../api'
import { Badge, Button, Field } from '../../../design/ui'
import { useI18n } from '../../../i18n/I18nProvider'
import { ListLayout } from '../ListLayout'
import { useTicketPanel } from '../panelParam'
import { useNow } from '../../../ui/useNow'
import { ShortMarkdownEdit } from '../../markdown-editor/ShortEdit'
import { ShortMarkdownField } from '../../markdown-editor/ShortField'
import { shortLength, shortText } from '../../../ui/shortCount'
import { buildSections, defaultDefinition, emptyFilter } from '../viewModel'
import { focusFirstOver } from '../../../ui/countedInput'
import { noAnswer, useRetryKey } from '../../../ui/lostAnswer'
import { SHORT_NAME_MAX } from '../../../ui/fieldLimits'
import { useSession } from '../../identity/useSession'
import { keptEditBase } from '../../../app/keptEdit'
import { planningScope } from '../../../app/unsent'
import { SHORT_TEXT_MAX, type Run, useShortWrite, useProjectRows, useRowStateChange, StateRefusals, labelSet } from './shared'
import { PlanningDeleteDialog } from './DeleteDialog'
import { type Command, createFailure, DialogFailure, useDialogCommand, useDoneAfterAll, useSentItem } from './command'

export function MilestoneSection({ projectId, workspaceId, planning, run, command }: { projectId: string; workspaceId: string; planning: ProjectPlanning; run: Run; command: Command }) {
  const { t } = useI18n()
  const manage = planning.canManage
  const [creating, setCreating] = useState(false)
  const [removing, setRemoving] = useState<Milestone | null>(null)
  return (
    <div className="planning-body">
      {/* Made the way a Sprint is made: a button at the top that opens a dialog (PR-12). */}
      {manage ? <div className="planning-head-actions"><Button type="button" onClick={() => setCreating(true)}>{t('planning.milestone.new')}</Button></div> : null}
      {creating ? <MilestoneCreateDialog projectId={projectId} planning={planning} command={command} onDone={() => setCreating(false)} /> : null}
      {removing ? <PlanningDeleteDialog kind="milestones" item={removing} gone={!planning.milestones.some((item) => item.id === removing.id)} manage={manage} targets={planning.milestones.filter((item) => item.state === 'OPEN')} command={command} onDone={() => setRemoving(null)} /> : null}
      {planning.milestones.length === 0 ? <p className="hint" data-empty="milestones">{t(manage ? 'planning.milestone.empty' : 'planning.milestone.emptyReadOnly')}</p> : null}
      {planning.milestones.map((milestone) => (
        <MilestoneCard key={milestone.id} milestone={milestone} projectId={projectId} workspaceId={workspaceId} manage={manage} run={run} onRemove={() => setRemoving(milestone)} />
      ))}
      <small className="field-hint">{t('planning.milestone.hint')}</small>
    </div>
  )
}

function MilestoneCreateDialog({ projectId, planning, command, onDone }: { projectId: string; planning: ProjectPlanning; command: Command; onDone: () => void }) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [target, setTarget] = useState('')
  const [description, setDescription] = useState('')
  const { keyFor } = useRetryKey()
  const asked = useDialogCommand(command, t('planning.milestone.new'), onDone)
  const { send, busy, refused } = asked
  const body = { name: name.trim(), ...(shortText(description) ? { description: shortText(description) } : {}), targetOn: target || null }
  const sent = useSentItem(planning.milestones, body, (item, was) => item.name === was.name && item.targetOn === was.targetOn && (item.description ?? '') === (was.description ?? ''))
  useDoneAfterAll(asked.lost && sent.made, t('planning.done.created', { name: body.name }), onDone)
  const off = busy || refused || !planning.canManage

  async function create(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    if (!name.trim() || off || shortLength(description) > SHORT_TEXT_MAX) return
    sent.note()
    if (await send(() => api.createMilestone(projectId, body, keyFor(body)))) asked.close()
  }
  return (
    <TypedDialog open title={t('planning.milestone.new')} onClose={onDone}>
      <form className="view-form planning-form" onSubmit={(event) => void create(event)}>
        <Field label={t('planning.milestone.name')} limit={{ value: name, max: SHORT_NAME_MAX }}><input autoFocus value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <div className="field">
          <span className="field-label">{t('planning.milestone.description')}</span>
          <ShortMarkdownField label={t('planning.milestone.description')} value={description} maxChars={SHORT_TEXT_MAX} onChange={setDescription} />
        </div>
        <label className="field planning-target"><span>{t('planning.milestone.target')}</span><input type="date" value={target} onChange={(event) => setTarget(event.target.value)} /></label>
        <div className="dialog-actions">
          <DialogFailure text={planning.canManage ? createFailure(t, asked, sent) : t('planning.error.refused')} />
          <Button type="button" variant="secondary" onClick={onDone}>{t('view.cancel')}</Button>
          <Button type="submit" disabled={!name.trim() || off}>{t('planning.milestone.create')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}

function daySpan(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

function localDay(iso: string): string {
  const date = new Date(iso)
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function MilestoneCard({ milestone, projectId, workspaceId, manage, run, onRemove }: { milestone: Milestone; projectId: string; workspaceId: string; manage: boolean; run: Run; onRemove: () => void }) {
  const keptBase = keptEditBase(useSession().data?.id, 'milestone-description', milestone.id)
  const { t } = useI18n()
  const { tickets } = useProjectRows(projectId, workspaceId)
  const now = useNow()
  const [expanded, setExpanded] = useState(false)
  const writes = useShortWrite(projectId)
  const setState = (state: Milestone['state']) => void run(() => api.updateMilestone(milestone.id, { expectedVersion: milestone.version, state }))
  const linked = tickets.filter((ticket) => ticket.hierarchyKind !== 'EPIC' && ticket.milestones.some((item) => item.id === milestone.id) && ticket.stateCategory !== 'CANCELED')
  const done = linked.filter((ticket) => ticket.stateCategory === 'DONE').length
  const percent = linked.length === 0 ? 0 : Math.round((done / linked.length) * 100)
  const today = localDay(new Date(now).toISOString())
  const remaining = milestone.targetOn ? daySpan(today, milestone.targetOn) : null
  const reachedDay = milestone.reachedAt ? localDay(milestone.reachedAt) : null
  const reachedDelta = milestone.state === 'REACHED' && reachedDay && milestone.targetOn ? daySpan(reachedDay, milestone.targetOn) : null
  const warning = milestone.state === 'OPEN' && remaining !== null && remaining < 0
  return (
    <article className={`planning-item state-${milestone.state.toLowerCase()}${warning ? ' is-warning' : ''}`}>
      <div className="planning-item-main">
        <strong>{milestone.name}</strong>
        <Badge tone={milestone.state === 'REACHED' ? 'accent' : 'neutral'}>{t(`planning.milestone.state.${milestone.state}`)}</Badge>
        {milestone.targetOn ? <small>{milestone.targetOn}</small> : null}
        {linked.length > 0 ? <small>{t('planning.milestone.progress', { done: done, total: linked.length, percent: String(percent) })}</small> : null}
        {milestone.state === 'OPEN' && remaining !== null ? (
          <small className={warning ? 'field-error' : 'hint'}>
            {remaining < 0 ? t('planning.milestone.overdue', { days: String(-remaining) }) : remaining === 0 ? t('planning.milestone.dueToday') : t('planning.milestone.remaining', { days: String(remaining) })}
          </small>
        ) : null}
        {milestone.state === 'REACHED' ? (
          <small>
            {reachedDay === null ? t('planning.milestone.reachedUnknown') : reachedDelta === null ? t('planning.milestone.reachedOn', { date: reachedDay }) : reachedDelta > 0 ? t('planning.milestone.early', { days: String(reachedDelta) }) : reachedDelta < 0 ? t('planning.milestone.late', { days: String(-reachedDelta) }) : t('planning.milestone.onTime')}
          </small>
        ) : null}
        <button type="button" className="btn btn-ghost" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          {expanded ? t('planning.sprint.hideTickets') : t('planning.sprint.showTickets')}
        </button>
      </div>
      <ShortMarkdownEdit
        value={milestone.description}
        version={milestone.version}
        label={t('planning.milestone.description')}
        canEdit={manage}
        maxChars={SHORT_TEXT_MAX}
        empty={t('planning.milestone.descriptionEmpty')}
        editLabel={t('planning.milestone.descriptionEdit')}
        save={(description, expectedVersion) => writes.write(() => api.updateMilestone(milestone.id, { expectedVersion, description }))}
        reread={async () => { const latest = (await writes.planning()).milestones.find((item) => item.id === milestone.id)!; return { value: latest.description, version: latest.version } }}
        kept={{ base: keptBase, part: 'description' }}
        unsent={{ scope: planningScope(projectId, milestone.id), part: 'description' }}
        errorText={(cause) => t(noAnswer(cause) ? 'lost.save' : 'planning.milestone.descriptionFailed')}
      />
      {manage ? (
        <div className="planning-actions">
          {milestone.state === 'OPEN' ? (
            <>
              <Button type="button" variant="secondary" onClick={() => setState('REACHED')}>{t('planning.milestone.reach')}</Button>
              <Button type="button" variant="ghost" onClick={() => setState('CANCELED')}>{t('planning.milestone.cancel')}</Button>
            </>
          ) : (
            <Button type="button" variant="ghost" onClick={() => setState('OPEN')}>{t('planning.milestone.reopen')}</Button>
          )}
          <Button type="button" variant="ghost" disabled={milestone.state !== 'CANCELED'} onClick={onRemove}>{t('planning.delete.action')}</Button>
          {milestone.state !== 'CANCELED' ? <small className="field-hint">{t(milestone.state === 'REACHED' ? 'planning.delete.reopenMilestone' : 'planning.delete.cancelMilestone')}</small> : null}
        </div>
      ) : null}
      {expanded ? <MilestoneTickets milestone={milestone} projectId={projectId} workspaceId={workspaceId} /> : null}
    </article>
  )
}

function MilestoneTickets({ milestone, projectId, workspaceId }: { milestone: Milestone; projectId: string; workspaceId: string }) {
  const { t } = useI18n()
  const { board, tickets } = useProjectRows(projectId, workspaceId)
  const { selectedId, open } = useTicketPanel()
  const states = useRowStateChange(projectId)
  if (!board) return <p className="hint" role="status">{t('loading')}</p>
  const definition = { ...defaultDefinition(), group: 'STATUS' as const, filter: { ...emptyFilter(), milestoneIds: [milestone.id] } }
  const sections = buildSections(tickets, definition, { states: board.states, labels: labelSet(t) })
  return (
    <div className="sprint-tickets">
      {sections.length === 0 ? <p className="hint">{t('planning.milestone.noTickets')}</p> : null}
      <StateRefusals refusals={states.refusals} />
      <ListLayout
        sections={sections}
        selectedId={selectedId}
        compact
        wide={false}
        states={board.states}
        busy={states.busy}
        canEdit={() => board.canEdit}
        onOpen={open}
        onState={states.change}
      />
    </div>
  )
}
