import type { SelectHTMLAttributes } from 'react'
import { ChosenSelect } from '../../design/ChosenSelect'
import { useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import type { BoardTicket, LabelGroup, ProjectMember, Ticket, TicketLabel, TicketType } from '@penfii/contracts'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import type { ProjectContext } from './projectContext'
import { PRIORITIES, isPriority } from './ticketModel'
import { refreshOwn } from '../../data/ownWrites'
import { useLabelGroups } from './labelGroups'
import { CountedInput } from '../../ui/countedInput'
import { LABEL_NAME_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../../ui/shortCount'
import { noAnswer } from '../../ui/lostAnswer'

/*
 * Field editors shared by the Create Ticket panel and the Ticket detail panel, so both read and
 * write the same value shapes from the same option lists.
 */

export function PropRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="prop-row">
      <span className="prop-label">{label}</span>
      <div className="prop-value">{children}</div>
    </div>
  )
}

/**
 * A field's select. In the ticket panel each choice is saved at once, so it is a ChosenSelect (X2-08: browsing with the
 * arrow keys saves nothing until Enter or leaving it). In a form (`draft`), the form's own button saves, so it is a plain select.
 */
function FieldSelect({ draft, value, onChoose, ...rest }: Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange'> & { draft?: boolean; value: string; onChoose: (value: string) => void }) {
  if (draft) return <select {...rest} value={value} onChange={(event) => onChoose(event.target.value)} />
  // Each choice is saved at once and the panel disables the select while it runs: the chosen value stays shown (SEL-2).
  return <ChosenSelect {...rest} value={value} holdChosen onChoose={onChoose} />
}

/**
 * A value of a Project that is read-only (archived, PFI-178): the text itself, with no picker and no arrow, so nothing looks
 * as if it could be pressed. Its name is the row's label next to it.
 */
function Frozen({ text }: { text: string }) {
  return <span className="prop-frozen">{text}</span>
}

export function PriorityField({ value, onChange, disabled, draft, frozen }: { value: string | null; onChange: (value: string | null) => void; disabled: boolean; draft?: boolean; frozen?: boolean }) {
  const { t } = useI18n()
  if (frozen) return <Frozen text={isPriority(value) ? t(`work.priority.${value}`) : t('work.priority.none')} />
  return (
    <FieldSelect draft={draft} aria-label={t('work.field.priority')} value={isPriority(value) ? value : ''} onChoose={(next) => onChange(next || null)} disabled={disabled}>
      <option value="">{t('work.priority.none')}</option>
      {PRIORITIES.map((priority) => (
        <option key={priority} value={priority}>{t(`work.priority.${priority}`)}</option>
      ))}
    </FieldSelect>
  )
}

/** Who asked for the work. A person is always named (the creator until changed); it gives no access. */
export function RequesterField({ value, fallbackName, members, onChange, disabled, describedBy, draft, frozen }: { value: string | null; fallbackName?: string | null; members: ProjectMember[]; onChange: (value: string) => void; disabled: boolean; describedBy?: string; draft?: boolean; frozen?: boolean }) {
  const { t } = useI18n()
  const known = members.some((member) => member.userId === value)
  if (frozen) return <Frozen text={members.find((member) => member.userId === value)?.displayName ?? fallbackName ?? ''} />
  return (
    <FieldSelect draft={draft} aria-label={t('work.field.requester')} aria-describedby={describedBy} value={value ?? ''} onChoose={(next) => { if (next) onChange(next) }} disabled={disabled}>
      {!known && value ? <option value={value}>{fallbackName ?? value}</option> : null}
      {members.map((member) => (
        <option key={member.userId} value={member.userId}>{member.displayName}</option>
      ))}
    </FieldSelect>
  )
}

export function AssigneeField({
  value,
  fallbackName,
  members,
  onChange,
  disabled,
  draft,
  frozen,
}: {
  value: string | null
  fallbackName?: string | null
  members: ProjectMember[]
  onChange: (value: string | null) => void
  disabled: boolean
  /** In a form that a button saves: a plain select. */
  draft?: boolean
  /** The Project is read-only: the name as text. */
  frozen?: boolean
}) {
  const { t } = useI18n()
  const known = members.some((member) => member.userId === value)
  if (frozen) return <Frozen text={value ? (members.find((member) => member.userId === value)?.displayName ?? fallbackName ?? '') : t('work.assignee.none')} />
  return (
    <FieldSelect draft={draft} aria-label={t('work.field.assignee')} value={value ?? ''} onChoose={(next) => onChange(next || null)} disabled={disabled}>
      <option value="">{t('work.assignee.none')}</option>
      {!known && value ? <option value={value}>{fallbackName ?? value}</option> : null}
      {members.map((member) => (
        <option key={member.userId} value={member.userId}>{member.displayName}</option>
      ))}
    </FieldSelect>
  )
}

export function TypeField({ value, types, onChange, disabled, draft, frozen }: { value: string | null; types: TicketType[]; onChange: (value: string | null) => void; disabled: boolean; draft?: boolean; frozen?: boolean }) {
  const { t } = useI18n()
  if (frozen) return <Frozen text={types.find((type) => type.id === value)?.name ?? t('work.type.none')} />
  return (
    <FieldSelect draft={draft} aria-label={t('work.field.type')} value={value ?? ''} onChoose={(next) => onChange(next || null)} disabled={disabled}>
      <option value="">{t('work.type.none')}</option>
      {types.map((type) => (
        <option key={type.id} value={type.id}>{type.name}</option>
      ))}
    </FieldSelect>
  )
}

export function DueDateField({ value, onChange, disabled, describedBy }: { value: string | null; onChange: (value: string | null) => void; disabled: boolean; describedBy?: string }) {
  const { t } = useI18n()
  return (
    <div className="prop-inline">
      <input type="date" aria-label={t('work.field.dueOn')} aria-describedby={describedBy} value={value ?? ''} disabled={disabled} onChange={(event) => onChange(event.target.value || null)} />
      {value && !disabled ? <Button type="button" variant="ghost" onClick={() => onChange(null)}>{t('work.due.clear')}</Button> : null}
    </div>
  )
}

export function LabelField({
  projectId,
  labels,
  selected,
  onChange,
  disabled,
  canCreate,
}: {
  projectId: string
  labels: TicketLabel[]
  selected: string[]
  onChange: (ids: string[]) => void
  disabled: boolean
  canCreate: boolean
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const create = useMutation({
    mutationFn: (value: string) => api.createProjectLabel(projectId, { name: value }),
    onSuccess: async () => {
      setName('')
      await refreshOwn(queryClient, [queryKeys.projectLabels(projectId)])
    },
    // It may be made after all: the labels beside the box then show it.
    onError: (cause) => { if (noAnswer(cause)) void refreshOwn(queryClient, [queryKeys.projectLabels(projectId)]) },
  })
  const busy = create.isPending
  const chosen = new Set(selected)

  function add() {
    const value = name.trim()
    if (!value || shortLength(value) > LABEL_NAME_MAX || busy) return
    create.mutate(value)
  }

  const grouped = useLabelGroups(projectId)
  const { workspaceId = '' } = useParams()
  const groups = grouped.groups.filter((group) => labels.some((label) => label.groupId === group.id))
  const toggle = (label: TicketLabel, group: LabelGroup | null) => {
    if (chosen.has(label.id)) return onChange(selected.filter((id) => id !== label.id))
    // Choosing another label of a single-choice group replaces the one there.
    const others = group?.selection === 'SINGLE' ? selected.filter((id) => labels.find((item) => item.id === id)?.groupId !== group.id) : selected
    onChange([...others, label.id])
  }
  const button = (label: TicketLabel, group: LabelGroup | null) => {
    const single = group?.selection === 'SINGLE'
    return (
      <button
        key={label.id}
        type="button"
        role={single ? 'radio' : undefined}
        className={chosen.has(label.id) ? 'label-toggle on' : 'label-toggle'}
        aria-pressed={single ? undefined : chosen.has(label.id)}
        aria-checked={single ? chosen.has(label.id) : undefined}
        disabled={disabled}
        onClick={() => toggle(label, group)}
      >
        {label.name}
      </button>
    )
  }
  // A Ticket restored with two labels of a single-choice group (the group changed meanwhile) is asked to keep one.
  const crowded = groups.filter((group) => group.selection === 'SINGLE' && selected.filter((id) => labels.find((item) => item.id === id)?.groupId === group.id).length > 1)

  const createForm = canCreate ? (
    <div className="label-create">
      <CountedInput
        limit={LABEL_NAME_MAX}
        aria-label={t('projects.labelName')}
        placeholder={t('projects.labelName')}
        value={name}
        onChange={(event) => { setName(event.target.value); create.reset() }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            add()
          }
        }}
      />
      <Button type="button" variant="secondary" disabled={!name.trim() || shortLength(name) > LABEL_NAME_MAX || busy} onClick={add}>{t('projects.addLabel')}</Button>
      {create.isError ? <small className="form-error" role="alert">{t(noAnswer(create.error) ? 'lost.check' : 'work.panel.saveError')}</small> : null}
    </div>
  ) : null

  if (groups.length === 0) {
    return (
      <div className="label-picker">
        {labels.length === 0 ? <span className="hint">{t('work.labels.empty')}</span> : null}
        {labels.map((label) => button(label, null))}
        {createForm}
      </div>
    )
  }
  const ungrouped = labels.filter((label) => !groups.some((group) => group.id === label.groupId))
  return (
    <div className="label-picker label-picker-grouped">
      {groups.map((group) => {
        const mine = labels.filter((label) => label.groupId === group.id)
        const single = group.selection === 'SINGLE'
        return (
          <fieldset key={group.id} className="label-section">
            <legend>{group.name}{single ? <small className="hint"> · {t('labelGroups.single')}</small> : null}</legend>
            <div role={single ? 'radiogroup' : 'group'} aria-label={group.name} className="label-section-items">
              {single ? (
                <button
                  type="button"
                  role="radio"
                  className={mine.some((label) => chosen.has(label.id)) ? 'label-toggle' : 'label-toggle on'}
                  aria-checked={!mine.some((label) => chosen.has(label.id))}
                  disabled={disabled}
                  onClick={() => onChange(selected.filter((id) => !mine.some((label) => label.id === id)))}
                >
                  {t('labelGroups.picker.none')}
                </button>
              ) : null}
              {mine.map((label) => button(label, group))}
            </div>
            {crowded.includes(group) ? <small className="field-error" role="alert">{t('labelGroups.picker.keepOne', { group: group.name })}</small> : null}
          </fieldset>
        )
      })}
      {ungrouped.length > 0 ? (
        <fieldset className="label-section">
          <legend>{t('labelGroups.none')}</legend>
          <div role="group" aria-label={t('labelGroups.none')} className="label-section-items">{ungrouped.map((label) => button(label, null))}</div>
        </fieldset>
      ) : null}
      {createForm}
      {workspaceId ? <Link className="label-manage-link" to={`/w/${workspaceId}/projects/${projectId}/settings`}>{t('labelGroups.picker.manage')}</Link> : null}
    </div>
  )
}

export function ParentField({
  value,
  options,
  fallback,
  allowNone,
  onChange,
  disabled,
  label,
}: {
  value: string | null
  options: BoardTicket[]
  fallback?: { id: string; key: string; title: string } | null
  allowNone: boolean
  onChange: (value: string | null) => void
  disabled: boolean
  label: string
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  // A long list is found by key or title (PR-09); the chosen parent stays in the list whatever is typed.
  const words = query.trim().toLowerCase()
  const shown = words ? options.filter((item) => item.id === value || `${item.key} ${item.title}`.toLowerCase().includes(words)) : options
  const select = (
    <select aria-label={label} value={value ?? ''} disabled={disabled} onChange={(event) => onChange(event.target.value || null)}>
      {allowNone || !value ? <option value="">{t('work.parent.none')}</option> : null}
      {fallback && !options.some((item) => item.id === fallback.id) ? <option value={fallback.id}>{fallback.key} · {fallback.title}</option> : null}
      {shown.map((item) => (
        <option key={item.id} value={item.id}>{item.key} · {item.title}</option>
      ))}
    </select>
  )
  if (options.length < 2) return select
  return (
    <div className="parent-field">
      <input type="search" aria-label={t('work.parent.find')} placeholder={t('work.parent.findPlaceholder')} value={query} disabled={disabled} onChange={(event) => setQuery(event.target.value)} />
      {select}
      {words && shown.every((item) => item.id === value) ? <small className="field-hint" role="status">{t('work.parent.noMatch')}</small> : null}
    </div>
  )
}

export function SprintField({
  ticket,
  ctx,
  disabled,
  onChange,
}: {
  ticket: Ticket
  ctx: ProjectContext
  disabled: boolean
  onChange: (sprintId: string | null) => void
}) {
  const { t } = useI18n()
  const open = (ctx.planning?.sprints ?? []).filter((sprint) => sprint.state === 'PLANNED' || sprint.state === 'ACTIVE')
  const current = ticket.sprint
  const assignable = ticket.hierarchyKind === 'TASK'
  return (
    <div className="sprint-field">
      <ChosenSelect
        aria-label={t('work.field.sprint')}
        value={current?.id ?? ''}
        disabled={disabled || !assignable}
        holdChosen
        onChoose={(next) => onChange(next || null)}
      >
        <option value="">{t('work.sprint.none')}</option>
        {current && !open.some((sprint) => sprint.id === current.id) ? <option value={current.id}>{current.name}</option> : null}
        {open.map((sprint) => (
          <option key={sprint.id} value={sprint.id}>{sprint.name}</option>
        ))}
      </ChosenSelect>
      {open.length === 0 && !current && assignable ? <small className="field-hint">{t('work.sprint.noneYet')}</small> : null}
      {ticket.hierarchyKind === 'SUBTASK' ? <small className="field-hint">{t('work.sprint.inherited')}</small> : null}
      {ticket.hierarchyKind === 'EPIC' ? <small className="field-hint">{t('work.sprint.epic')}</small> : null}
    </div>
  )
}

export function MilestoneField({
  ticket,
  ctx,
  disabled,
  onChange,
}: {
  ticket: Ticket
  ctx: ProjectContext
  disabled: boolean
  onChange: (ids: string[]) => void
}) {
  const { t } = useI18n()
  const linked = ticket.milestones.map((item) => item.id)
  const choices = [
    ...ticket.milestones,
    ...(ctx.planning?.milestones ?? []).filter((item) => item.state === 'OPEN' && !linked.includes(item.id)),
  ]
  if (choices.length === 0) return <span className="hint">{t('work.milestone.empty')}</span>
  return (
    <div className="label-picker">
      {choices.map((item) => (
        <button
          key={item.id}
          type="button"
          className={linked.includes(item.id) ? 'label-toggle on' : 'label-toggle'}
          aria-pressed={linked.includes(item.id)}
          disabled={disabled}
          onClick={() => onChange(linked.includes(item.id) ? linked.filter((id) => id !== item.id) : [...linked, item.id])}
        >
          {item.name}
        </button>
      ))}
    </div>
  )
}
