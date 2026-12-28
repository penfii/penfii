import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { api } from '../../api'
import { Button, Field, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { saidNote } from './saidByServer'
import { queries } from '../../data/queries'
import { PersonPicker } from '../spaces/PersonPicker'
import { describeParams } from './summary'
import type { MessageKey } from '../../i18n/messages'
import { automationQueries } from './queries'

type ExampleField = '' | 'status' | 'priority' | 'assignee'
type Picked = { value: string | null; label: string }
const NONE: Picked = { value: null, label: '' }
const PRIORITY = ['LOW', 'MEDIUM', 'HIGH', 'URGENT']

/**
 * Judges the saved draft against one ticket without doing anything. A ticket is chosen by its internal id (pasted from
 * its link); the preview says whether the caller may read it and what the rule would do.
 */
export function PreviewPanel({ ruleId, workspaceId, dirty, isEvent, projectId }: { ruleId: string; workspaceId: string; dirty: boolean; isEvent: boolean; projectId: string }) {
  const { t, has } = useI18n()
  const [field, setField] = useState<ExampleField>('')
  const [before, setBefore] = useState<Picked>(NONE)
  const [after, setAfter] = useState<Picked>(NONE)
  const [ticket, setTicket] = useState('')
  const [picked, setPicked] = useState('')
  const [q, setQ] = useState('')
  const found = useQuery({
    ...automationQueries.ticketSearch(workspaceId, q),
    enabled: q.trim().length >= 2,
  })
  const board = useQuery({ ...queries.projectBoard(projectId), enabled: isEvent && field === 'status' && projectId !== '' })
  const example = isEvent && field ? { field, before: before.value, after: after.value } : null
  const run = useMutation({ mutationFn: () => api.previewAutomationRule(ruleId, ticket.trim() || null, example) })
  const choose = (which: 'before' | 'after', value: Picked) => (which === 'before' ? setBefore(value) : setAfter(value))
  const sideField = (which: 'before' | 'after', current: Picked) => {
    const label = t(which === 'before' ? 'automation.preview.example.before' : 'automation.preview.example.after')
    if (field === 'assignee') {
      return (
        <div key={which}>
          <PersonPicker workspaceId={workspaceId} taken={new Set()} label={label} onPick={(person) => choose(which, { value: person.id, label: person.displayName })} />
          <p className="hint">{current.value ? current.label : t('automation.preview.example.empty')}</p>
        </div>
      )
    }
    const options = field === 'status' ? (board.data?.states ?? []).map((st) => ({ value: st.id, label: st.name })) : PRIORITY.map((p) => ({ value: p, label: p }))
    return (
      <Field key={which} label={label}>
        <Select value={current.value ?? ''} onChange={(event) => choose(which, { value: event.target.value || null, label: event.target.value })}>
          <option value="">{t('automation.preview.example.empty')}</option>
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
      </Field>
    )
  }
  return (
    <div className="automation-step-body">
      <p className="hint">{t('automation.preview.lead')}</p>
      {dirty ? <p className="hint" role="status">{t('automation.preview.saveFirst')}</p> : null}
      <Field label={t('automation.preview.search')} hint={t('automation.preview.searchHint')}>
        <input value={q} onChange={(event) => setQ(event.target.value)} />
      </Field>
      {found.data && found.data.results.length === 0 ? <p className="hint" role="status">{t('automation.preview.noTicket')}</p> : null}
      {found.data?.results.length ? (
        <ul className="automation-rules" aria-label={t('automation.preview.results')}>
          {found.data.results.map((hit) => (
            <li key={hit.id}>
              <Button variant={hit.id === ticket ? 'secondary' : 'ghost'} aria-pressed={hit.id === ticket} onClick={() => { setTicket(hit.id); setPicked(hit.title) }}>{hit.title}</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {ticket ? <p className="hint">{t('automation.preview.chosen', { title: picked })}</p> : null}
      {isEvent ? (
        <fieldset className="automation-options">
          <legend>{t('automation.preview.example.title')}</legend>
          <p className="hint">{t('automation.preview.example.lead')}</p>
          <Field label={t('automation.preview.example.field')}>
            <Select value={field} onChange={(event) => { setField(event.target.value as ExampleField); setBefore(NONE); setAfter(NONE) }}>
              <option value="">{t('automation.preview.example.none')}</option>
              <option value="status">{t('automation.field.status')}</option>
              <option value="priority">{t('automation.field.priority')}</option>
              <option value="assignee">{t('automation.field.assignee')}</option>
            </Select>
          </Field>
          {field ? <>{sideField('before', before)}{sideField('after', after)}</> : null}
        </fieldset>
      ) : null}
      <Button onClick={() => run.mutate()} disabled={run.isPending || dirty || !ticket}>{t('automation.preview.run')}</Button>
      {run.isError ? <p role="alert" className="form-error">{t('automation.error.invalid')}</p> : null}
      {run.data ? (
        <div className="automation-preview" aria-live="polite">
          <p><strong>{t(`automation.preview.${run.data.outcome}` as MessageKey)}</strong>{run.data.ticketKey ? ` · ${run.data.ticketKey}` : ''}</p>
          {run.data.note ? <p className="hint">{saidNote(run.data.note, run.data.noteCode, { t, has })}</p> : null}
          <ol>
            {run.data.actions.map((action) => (
              <li key={action.stepNo}>
                <strong>{t(`automation.action.${action.kind}` as MessageKey)}</strong>
                {action.problem ? <p className="form-error">{t('automation.preview.missingVariable', { name: action.problem.replace('missing_variable:', '') })}</p> : (
                  <dl className="automation-preview-fields">
                    {describeParams(action.params, t).map((row) => <div key={row.label} style={{ display: 'contents' }}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
                  </dl>
                )}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  )
}
