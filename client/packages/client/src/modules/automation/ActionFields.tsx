import { useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Button, Field, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { failedOf, QueryError } from '../../ui/QueryError'
import { PersonPicker } from '../spaces/PersonPicker'
import { VariableText } from './VariableField'
import { automationQueries } from './queries'

const isVariable = (value: string) => value.startsWith('{{')

/**
 * A person: the person who caused the event or another variable the trigger offers, or one found by name. The stored value is the
 * id (or the `{{variable}}`); the name is shown, never the id.
 */
export function PersonField({ workspaceId, label, value, variables, onChange, assigneeIn = [] }: { workspaceId: string; label: string; value: string; variables: readonly string[]; onChange: (next: string) => void; assigneeIn?: readonly string[] }) {
  const { t } = useI18n()
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 })
  const presets = ['{{actor.id}}', '{{ticket.requester}}', '{{ticket.assignee}}'].filter((p) => variables.includes(p.slice(2, -2)) || p === '{{ticket.requester}}')
  const specific = value !== '' && !isVariable(value)
  const [choosing, setChoosing] = useState(false)
  const mode = specific || choosing ? 'person' : value
  const name = people.data?.find((p) => p.userId === value)?.displayName
  return (
    <div className="automation-person-field">
      <Field label={label}>
        <Select value={mode} onChange={(event) => { setChoosing(event.target.value === 'person'); onChange(event.target.value === 'person' ? '' : event.target.value) }}>
          <option value="">{t('automation.choose')}</option>
          {presets.map((p) => <option key={p} value={p}>{t(`automation.person.${p.slice(2, -2)}` as MessageKey)}</option>)}
          <option value="person">{t('automation.param.assignee.person')}</option>
        </Select>
      </Field>
      {mode === 'person' && assigneeIn.length > 0 ? (
        <AssigneeSelect workspaceId={workspaceId} projectIds={assigneeIn} label={t('automation.assignee.choose')} value={specific ? value : ''} onPick={(id) => onChange(id)} />
      ) : mode === 'person' ? (
        <>
          {specific ? <p className="hint">{t('automation.condition.person', { name: name ?? '…' })}</p> : null}
          <PersonPicker workspaceId={workspaceId} taken={new Set()} label={t('automation.condition.pickPerson')} onPick={(p) => onChange(p.id)} />
        </>
      ) : null}
    </div>
  )
}

/**
 * A person a rule may give a Ticket to: the server refuses anyone who does not take part in every Project concerned,
 * so only they are offered. A saved person who no longer does stays visible, and is said to be outside.
 */
export function AssigneeSelect({ workspaceId, projectIds, label, value, onPick }: { workspaceId: string; projectIds: readonly string[]; label: string; value: string; onPick: (userId: string, displayName: string) => void }) {
  const { t } = useI18n()
  const { failed, loaded, options } = useQueries({
    queries: projectIds.map((id) => queries.projectMembers(id)),
    combine: (lists) => {
      const all = lists.every((list) => list.data !== undefined)
      return {
        failed: failedOf(...lists),
        loaded: all,
        options: all ? (lists[0]?.data ?? []).filter((member) => lists.every((list) => list.data!.some((other) => other.userId === member.userId))) : [],
      }
    },
  })
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 })
  const outside = loaded && value !== '' && !options.some((member) => member.userId === value)
  // An empty list would read as "nobody takes part".
  if (failed && !loaded) return <QueryError query={failed} compact />
  return (
    <Field label={label} hint={t('automation.assignee.membersOnly')}>
      <Select value={value} onChange={(event) => onPick(event.target.value, options.find((member) => member.userId === event.target.value)?.displayName ?? '')}>
        <option value="">{t('automation.choose')}</option>
        {outside ? <option value={value}>{t('automation.assignee.outside', { name: people.data?.find((person) => person.userId === value)?.displayName ?? '…' })}</option> : null}
        {options.map((member) => <option key={member.userId} value={member.userId}>{member.displayName}</option>)}
      </Select>
    </Field>
  )
}

/** Labels of the rule's Project, found by typing part of a name and checked on or off. */
export function LabelsField({ projectId, value, onChange }: { projectId: string; value: string[]; onChange: (next: string[]) => void }) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const labels = useQuery({ ...queries.projectLabels(projectId), enabled: projectId !== '' })
  if (projectId === '') return <p className="hint">{t('automation.param.labelsOneProject')}</p>
  const shown = (labels.data ?? []).filter((l) => l.name.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <fieldset className="automation-labels-field">
      <legend>{t('automation.param.labels')}</legend>
      <input aria-label={t('automation.param.labelsSearch')} value={query} onChange={(event) => setQuery(event.target.value)} />
      <ul>
        {shown.map((l) => (
          <li key={l.id}>
            <label><input type="checkbox" checked={value.includes(l.id)} onChange={(event) => onChange(event.target.checked ? [...value, l.id] : value.filter((id) => id !== l.id))} /> {l.name}</label>
          </li>
        ))}
      </ul>
      {labels.isSuccess && shown.length === 0 ? <p className="hint">{t('picker.none')}</p> : null}
      <p className="hint">{t('automation.param.labelsHint')}</p>
    </fieldset>
  )
}

export function TypeField({ projectId, value, onChange }: { projectId: string; value: string; onChange: (next: string) => void }) {
  const { t } = useI18n()
  const types = useQuery({ ...queries.projectTypes(projectId), enabled: projectId !== '' })
  if (projectId === '') return null
  return (
    <Field label={t('automation.param.type')}>
      <Select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t('automation.param.keep')}</option>
        {(types.data ?? []).map((ty) => <option key={ty.id} value={ty.id}>{ty.name}</option>)}
      </Select>
    </Field>
  )
}

/** A date or number that can also be cleared: "leave as is", a value, or "clear it" (stored as null). */
export function ClearableInput({ label, kind, value, onChange }: { label: string; kind: 'date' | 'number' | 'datetime-local'; value: unknown; onChange: (next: unknown) => void }) {
  const { t } = useI18n()
  const [mode, setMode] = useState<'keep' | 'set' | 'clear'>(value === null ? 'clear' : typeof value === 'string' || typeof value === 'number' ? 'set' : 'keep')
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? (kind === 'datetime-local' ? value.slice(0, 16) : value) : ''
  const choose = (next: 'keep' | 'set' | 'clear') => {
    setMode(next)
    onChange(next === 'clear' ? null : undefined)
  }
  return (
    <div className="automation-clearable">
      <Field label={label}>
        <Select value={mode} onChange={(event) => choose(event.target.value as 'keep' | 'set' | 'clear')}>
          <option value="keep">{t('automation.param.keep')}</option>
          <option value="set">{t('automation.param.set')}</option>
          <option value="clear">{t('automation.param.clear')}</option>
        </Select>
      </Field>
      {mode === 'set' ? (
        <Field label={t('automation.param.value')}>
          <input type={kind} min={kind === 'number' ? 0 : undefined} step={kind === 'number' ? 'any' : undefined} value={text} onChange={(event) => onChange(event.target.value === '' ? undefined : kind === 'datetime-local' ? new Date(event.target.value).toISOString() : event.target.value)} />
        </Field>
      ) : null}
    </div>
  )
}

export function ChannelField({ workspaceId, value, onChange }: { workspaceId: string; value: string; onChange: (next: string) => void }) {
  const { t } = useI18n()
  const space = useQuery(queries.space(workspaceId))
  return (
    <Field label={t('automation.param.channel')}>
      <Select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t('automation.choose')}</option>
        {(space.data?.channels ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select>
    </Field>
  )
}

export function SprintField({ projectId, value, onChange }: { projectId: string; value: string; onChange: (next: string) => void }) {
  const { t } = useI18n()
  const planning = useQuery({ ...queries.projectPlanning(projectId), enabled: projectId !== '' })
  if (projectId === '') return <p className="hint">{t('automation.param.labelsOneProject')}</p>
  return (
    <Field label={t('automation.param.sprint')}>
      <Select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t('automation.choose')}</option>
        {(planning.data?.sprints ?? []).filter((s) => s.state === 'PLANNED' || s.state === 'ACTIVE').map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </Select>
    </Field>
  )
}

/** A state of a Project's workflow, by name. */
export function StatusField({ projectId, label, value, onChange, optional = false }: { projectId: string; label: string; value: string; onChange: (next: string) => void; optional?: boolean }) {
  const { t } = useI18n()
  const board = useQuery({ ...queries.projectBoard(projectId), enabled: projectId !== '' })
  return (
    <Field label={label}>
      <Select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{optional ? t('automation.param.initialDefault') : t('automation.choose')}</option>
        {(board.data?.states ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </Select>
    </Field>
  )
}

export function ProjectField({ workspaceId, projectIds, label, value, onChange, optional = false }: { workspaceId: string; projectIds: readonly string[]; label: string; value: string; onChange: (next: string) => void; optional?: boolean }) {
  const { t } = useI18n()
  const space = useQuery(queries.space(workspaceId))
  return (
    <Field label={label}>
      <Select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{optional ? t('automation.param.sameProject') : t('automation.choose')}</option>
        {(space.data?.projects ?? []).filter((p) => projectIds.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </Select>
    </Field>
  )
}

/**
 * A ticket for a parent, relation or dependency action (PFI-069 #9): found by its key or title, never typed as an id. A
 * `{{variable}}` from the trigger can still be used instead.
 */
export function TicketField({ workspaceId, label, value, variables, onChange }: { workspaceId: string; label: string; value: string; variables: readonly string[]; onChange: (next: string) => void }) {
  const { t } = useI18n()
  const [q, setQ] = useState('')
  const [byVariable, setByVariable] = useState(isVariable(value))
  const found = useQuery({
    ...automationQueries.ticketSearch(workspaceId, q),
    enabled: !byVariable && q.trim().length >= 2,
  })
  const fixed = value !== '' && !isVariable(value)
  const chosen = useQuery({ ...queries.ticket(value), enabled: fixed && !byVariable })
  if (byVariable) {
    return (
      <div className="automation-ticket-field">
        <VariableText label={label} value={value} variables={variables} onChange={onChange} />
        <Button type="button" variant="ghost" onClick={() => { setByVariable(false); if (isVariable(value)) onChange('') }}>{t('automation.ticket.find')}</Button>
      </div>
    )
  }
  return (
    <div className="automation-ticket-field">
      <Field label={label} hint={t('automation.ticket.hint')}>
        <input value={q} onChange={(event) => setQ(event.target.value)} />
      </Field>
      {found.data?.results.length ? (
        <ul className="directory-list" aria-label={t('automation.preview.results')}>
          {found.data.results.map((hit) => (
            <li key={hit.id}>
              <Button type="button" variant={hit.id === value ? 'secondary' : 'ghost'} aria-pressed={hit.id === value} onClick={() => { onChange(hit.id); setQ('') }}>{hit.title}</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {fixed ? (
        <p className="hint">
          {t('automation.ticket.chosen', { ticket: chosen.data ? `${chosen.data.key} ${chosen.data.title}` : '…' })}{' '}
          <Button type="button" variant="ghost" onClick={() => onChange('')}>{t('automation.ticket.clear')}</Button>
        </p>
      ) : null}
      <Button type="button" variant="ghost" onClick={() => setByVariable(true)}>{t('automation.ticket.variable')}</Button>
    </div>
  )
}
