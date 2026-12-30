import { useRef, useState, type FormEvent } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { CopyExcluded, CopyInclude, CopyTicketResult, Ticket } from '@penfii/contracts'
import { Button, Field, Select } from '../../design/ui'
import { focusFirstOver } from '../../ui/countedInput'
import { TICKET_TITLE_MAX } from '../../ui/fieldLimits'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { api } from '../../api'
import { useTicketPanel } from './panelParam'
import { checkInput, checkRow } from './transferStyles'
import { projectLabel } from '../../format'
import { refreshOwn } from '../../data/ownWrites'
import { refusalKey } from '../../ui/errorText'
import { liveProjects } from '../spaces/lifecycle'
import { noAnswer } from '../../ui/lostAnswer'

const DEFAULT_INCLUDE: CopyInclude = { priority: true, ticketType: true, labels: true, assignee: false, estimate: false, schedule: false, attachments: false }
const INCLUDE_KEYS = ['priority', 'ticketType', 'labels', 'assignee', 'estimate', 'schedule', 'attachments'] as const

/** What the person is told about a left-out value: a known reason in words, anything else in general terms. */
function excludedText({ t, has }: Pick<ReturnType<typeof useI18n>, 't' | 'has'>, item: CopyExcluded) {
  const field = `work.copy.excluded.field.${item.field}`
  const reason = `work.copy.excluded.reason.${item.reason}`
  return `${has(field) ? t(field) : item.field}${item.detail ? ` (${item.detail})` : ''}: ${has(reason) ? t(reason) : t('work.copy.excluded.reason.other')}`
}

const WORDED = ['channel_restricted', 'target_project_archived', 'attachments_too_large'] as const
function errorKey(cause: unknown): MessageKey {
  const code = isApiError(cause) ? cause.code : ''
  // The chosen state is reached by a normal transition; the workflow said no to it.
  if (code === 'transition_not_allowed' || code === 'transition_forbidden' || code === 'transition_input_required') return 'work.copy.error.transition'
  return refusalKey(cause, 'work.copy.error', WORDED)
}

/** The Copy dialog, opened from the Ticket's More (⋯) menu. */
export function CopyTicketDialog({ ticket, workspaceId, onClose }: { ticket: Ticket; workspaceId: string; onClose: () => void }) {
  const i18n = useI18n()
  const { t } = i18n
  const queryClient = useQueryClient()
  const panel = useTicketPanel()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const projects = liveProjects(space.data?.projects ?? []).filter((project) => project.participating !== false)
  const [target, setTarget] = useState(ticket.projectId)
  const [title, setTitle] = useState(ticket.title)
  // '' is the target's first state (the server's default); anything else is reached by a transition.
  const [statusId, setStatusId] = useState('')
  const workflow = useQuery({ ...queries.projectWorkflow(target), enabled: target.length > 0 })
  const states = workflow.data?.states ?? []
  const initial = states.find((state) => state.isInitial)
  const [include, setInclude] = useState<CopyInclude>(DEFAULT_INCLUDE)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const [done, setDone] = useState<CopyTicketResult | null>(null)
  // One key per input: a retry of the same copy is the same copy, a changed input is a new one.
  const attempt = useRef<{ signature: string; key: string } | null>(null)
  const signature = JSON.stringify([target, title.trim(), include, statusId])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || title.trim() === '') return
    if (focusFirstOver(event.currentTarget)) return
    setBusy(true)
    setError(null)
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() }
    try {
      const result = await api.copyTicket(ticket.id, { targetProjectId: target, title: title.trim() === ticket.title ? undefined : title.trim(), include, statusId: statusId === '' ? undefined : statusId }, attempt.current.key)
      attempt.current = null
      await refreshOwn(queryClient, [queryKeys.projectBoard(result.ticket.projectId)])
      if (result.excluded.length === 0) {
        notify({ message: t('work.copy.done', { key: result.ticket.key }) })
        onClose()
        panel.open(result.ticket.id)
      } else {
        setDone(result)
      }
    } catch (cause) {
      setError(noAnswer(cause) ? 'lost.again' : errorKey(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <TypedDialog open title={t('work.copy.title', { key: ticket.key })} onClose={onClose}>
      {done ? (
        <div>
          <p role="status">{t('work.copy.done', { key: done.ticket.key })}</p>
          <h3>{t('work.copy.excluded')}</h3>
          <ul>
            {done.excluded.map((item, index) => <li key={`${item.field}-${index}`}>{excludedText(i18n, item)}</li>)}
          </ul>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" onClick={onClose}>{t('close')}</Button>
            <Button type="button" variant="primary" onClick={() => { onClose(); panel.open(done.ticket.id) }}>{t('work.copy.open')}</Button>
          </div>
        </div>
      ) : (
        <form className="stack" onSubmit={(event) => void submit(event)}>
          <p className="hint">{t('work.copy.lead')}</p>
          <Field label={t('work.copy.target')}>
            <Select value={target} disabled={busy} onChange={(event) => { setTarget(event.target.value); setStatusId('') }}>
              {projects.length === 0 ? <option value={ticket.projectId}>{ticket.projectId}</option> : null}
              {projects.map((project) => <option key={project.id} value={project.id}>{projectLabel(project, projects)}</option>)}
            </Select>
          </Field>
          <Field label={t('work.copy.status')}>
            <Select value={statusId} disabled={busy || !workflow.isSuccess} onChange={(event) => setStatusId(event.target.value)}>
              <option value="">{initial ? t('work.copy.statusInitial', { name: initial.name }) : t('work.copy.statusInitial', { name: '…' })}</option>
              {states.filter((state) => !state.isInitial).map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
            </Select>
          </Field>
          <Field label={t('work.copy.titleField')} limit={{ value: title, max: TICKET_TITLE_MAX }}>
            <input value={title} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
          </Field>
          <fieldset disabled={busy}>
            <legend>{t('work.copy.include')}</legend>
            <div className="fluid-grid" style={{ ['--cell-min' as string]: '11rem' }}>
            {INCLUDE_KEYS.map((key) => (
              <label key={key} style={checkRow}>
                <input style={checkInput} type="checkbox" checked={include[key]} onChange={(event) => setInclude({ ...include, [key]: event.target.checked })} />
                {t(`work.copy.include.${key}` as MessageKey)}
              </label>
            ))}
            </div>
          </fieldset>
          <p className="hint">{t('work.copy.requesterNote')}</p>
          <div className="dialog-actions">
            {error ? <p className="form-error" role="alert">{t(error)}</p> : null}
            <Button type="button" variant="secondary" onClick={onClose}>{t('cancel')}</Button>
            <Button type="submit" variant="primary" disabled={busy || title.trim() === ''}>{busy ? t('work.copy.submitting') : t('work.copy.submit')}</Button>
          </div>
        </form>
      )}
    </TypedDialog>
  )
}
