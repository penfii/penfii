import { useRef, useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { Ticket } from '@penfii/contracts'
import { Button, Dialog, Field, Select } from '../../design/ui'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'
import { api } from '../../api'
import { projectLabel } from '../../format'
import { refreshOwn } from './ownWrites'
import { liveProjects } from '../spaces/lifecycle'

function errorKey(cause: unknown): MessageKey {
  const code = isApiError(cause) ? cause.code : ''
  if (code === 'mirror_exists' || code === 'mirror_same_project' || code === 'source_not_live' || code === 'target_project_archived') return `work.mirror.error.${code}`
  if (isApiError(cause) && (cause.status === 403 || cause.status === 404)) return 'work.mirror.error.notAllowed'
  return 'work.mirror.error.generic'
}

/** The Mirror dialog, opened from the Ticket's More (⋯) menu: show the Ticket on another Project's Board. */
export function MirrorTicketDialog({ ticket, workspaceId, sourceStatusName, onClose }: { ticket: Ticket; workspaceId: string; sourceStatusName: string; onClose: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const projects = liveProjects(space.data?.projects ?? []).filter((project) => project.participating !== false && project.id !== ticket.projectId)
  const sourceName = (space.data?.projects ?? []).find((project) => project.id === ticket.projectId)?.name ?? ''
  const [target, setTarget] = useState('')
  const [column, setColumn] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const board = useQuery({ ...queries.projectBoard(target), enabled: target !== '' })
  const columns = board.data?.columns ?? []
  const chosenColumn = columns.some((item) => item.stateId === column) ? column : (columns.find((item) => board.data?.states.find((state) => state.id === item.stateId)?.isInitial)?.stateId ?? columns[0]?.stateId ?? '')
  const canEdit = board.data?.canEdit === true
  // One key per input: a retry of the same placement is the same placement, a changed input is a new one.
  const attempt = useRef<{ signature: string; key: string } | null>(null)
  const signature = `${target}:${chosenColumn}`

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || target === '' || chosenColumn === '' || !canEdit) return
    setBusy(true)
    setError(null)
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() }
    try {
      await api.addTicketMirror(ticket.id, { projectId: target, statusId: chosenColumn }, attempt.current.key)
      attempt.current = null
      await refreshOwn(queryClient, [queryKeys.projectBoard(target), queryKeys.ticketMirrors(ticket.id)])
      notify({ message: t('work.mirror.done', { key: ticket.key }) })
      onClose()
    } catch (cause) {
      setError(errorKey(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open title={t('work.mirror.title', { key: ticket.key })} onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <p className="hint">{t('work.mirror.lead')}</p>
        <dl className="mirror-source">
          <dt>{t('work.mirror.sourceProject')}</dt>
          <dd>{sourceName}</dd>
          <dt>{t('work.mirror.sourceStatus')}</dt>
          <dd>{sourceStatusName}</dd>
        </dl>
        <Field label={t('work.mirror.target')}>
          <Select value={target} disabled={busy} onChange={(event) => { setTarget(event.target.value); setColumn('') }}>
            <option value="">{t('work.mirror.chooseProject')}</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{projectLabel(project, projects)}</option>)}
          </Select>
        </Field>
        <Field label={t('work.mirror.column')}>
          <Select value={chosenColumn} disabled={busy || target === '' || columns.length === 0} onChange={(event) => setColumn(event.target.value)}>
            {columns.map((item) => <option key={item.stateId} value={item.stateId}>{item.name}</option>)}
          </Select>
        </Field>
        {target !== '' && board.data && !canEdit ? <p className="form-error" role="alert">{t('work.mirror.error.notAllowed')}</p> : null}
        {error ? <p className="form-error" role="alert">{t(error)}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={onClose}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy || target === '' || chosenColumn === '' || !canEdit}>{busy ? t('work.mirror.submitting') : t('work.mirror.submit')}</Button>
        </div>
      </form>
    </Dialog>
  )
}
