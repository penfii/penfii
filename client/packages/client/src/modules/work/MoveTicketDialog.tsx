import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useNavigate } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { MoveNeed, MoveTicketResult, Ticket } from '@penfii/contracts'
import { Button, Dialog, Field, Select } from '../../design/ui'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'
import { api } from '../../api'
import { useTicketPanel } from './panelParam'
import { checkInput, checkRow } from './transferStyles'
import { projectLabel } from '../../format'
import { refreshOwn } from './ownWrites'
import { liveProjects } from '../spaces/lifecycle'

const NONE = '__none__'

function errorKey(cause: unknown): MessageKey {
  const code = isApiError(cause) ? cause.code : ''
  if (['channel_restricted', 'target_project_archived', 'subtree_has_trashed', 'subtree_too_large', 'no_compatible_state', 'version_conflict', 'same_project'].includes(code)) return `work.move.error.${code}` as MessageKey
  if (isApiError(cause) && (cause.status === 403 || cause.status === 404)) return 'work.move.error.notAllowed'
  return 'work.move.error.generic'
}

/** The Move dialog, opened from the Ticket's More (⋯) menu: it asks the server for the plan and never guesses a choice. */
export function MoveTicketDialog({ ticket, workspaceId, onClose }: { ticket: Ticket; workspaceId: string; onClose: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const panel = useTicketPanel()
  const navigate = useNavigate()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const projects = liveProjects(space.data?.projects ?? []).filter((project) => project.participating !== false && project.id !== ticket.projectId)
  const [target, setTarget] = useState('')
  const [mode, setMode] = useState<'SUBTREE' | 'DETACH' | ''>('')
  const [needMode, setNeedMode] = useState(false)
  const [plan, setPlan] = useState<MoveTicketResult | null>(null)
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MessageKey | null>(null)
  const attempt = useRef<{ signature: string; key: string } | null>(null)
  // The target is never chosen for the person: a move is not easy to take back, so one Tab and Enter must not make it.
  const chosenTarget = projects.some((project) => project.id === target) ? target : ''

  useEffect(() => {
    if (!chosenTarget) return
    let live = true
    setPlan(null)
    setError(null)
    setChoices({})
    setAcknowledged(false)
    api.moveTicketToProject(ticket.id, { targetProjectId: chosenTarget, expectedRevision: ticket.revisionNo, hierarchyMode: mode || undefined, dryRun: true }, newIdempotencyKey())
      .then((result) => {
        if (!live) return
        setPlan(result)
        const initial: Record<string, string> = {}
        for (const need of result.needs) {
          if (need.suggested) initial[needKey(need)] = need.suggested
          // A label with no match is left off unless the person picks one of the target's labels (PR-18).
          else if (need.kind === 'label') initial[needKey(need)] = NONE
        }
        setChoices(initial)
      })
      .catch((cause) => {
        if (!live) return
        if (isApiError(cause) && cause.code === 'hierarchy_split_requires_confirmation') {
          setNeedMode(true)
          // A child cannot take its parent along (the server refuses SUBTREE): it can only leave its parent, so that is
          // said, not asked (PR-18).
          if (ticket.parentId) setMode('DETACH')
        } else setError(errorKey(cause))
      })
    return () => { live = false }
  }, [ticket.id, ticket.revisionNo, ticket.parentId, chosenTarget, mode])

  const needs = plan?.needs ?? []
  // Labels the target has nothing for are one line, not a select each with "None" as its only choice (PR-18).
  const droppedLabels = needs.filter((need) => need.kind === 'label' && need.options.every((option) => option.id === null))
  const asked = needs.filter((need) => !droppedLabels.includes(need))
  const parentOnly = needMode && Boolean(ticket.parentId)
  const complete = chosenTarget !== '' && plan !== null && needs.every((need) => choices[needKey(need)] !== undefined) && (plan.loss.length === 0 || acknowledged) && (!needMode || mode !== '')

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !complete || !plan) return
    const body = buildBody(ticket, chosenTarget, mode, needs, choices, acknowledged)
    const signature = JSON.stringify(body)
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: newIdempotencyKey() }
    setBusy(true)
    setError(null)
    try {
      const result = await api.moveTicketToProject(ticket.id, body, attempt.current.key)
      attempt.current = null
      await refreshOwn(queryClient, [queryKeys.projectBoard(result.sourceProjectId), queryKeys.projectBoard(result.targetProjectId)])
      const targetName = projects.find((project) => project.id === result.targetProjectId)?.name ?? ''
      const destination = `/w/${workspaceId}/projects/${result.targetProjectId}?panel=ticket:${ticket.id}`
      // The ticket is no longer on this board: close its panel here (the board keeps its place and filters) and offer the new place.
      // It stays until dismissed: the ticket has left this screen, and this is the way to it (PR-18).
      notify({ sticky: true, message: t('work.move.done', { key: result.ticket?.key ?? '', project: targetName }), action: { label: t('work.move.openIn', { project: targetName }), run: () => { void navigate(destination) } } })
      onClose()
      panel.close()
    } catch (cause) {
      setError(errorKey(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open title={t('work.move.title', { key: ticket.key })} onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <p className="hint">{t('work.move.lead')}</p>
        <Field label={t('work.move.target')}>
          <Select value={chosenTarget} disabled={busy} onChange={(event) => setTarget(event.target.value)}>
            <option value="" disabled>{t('work.move.choose')}</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{projectLabel(project, projects)}</option>)}
          </Select>
        </Field>
        {parentOnly ? (
          <p className="hint">{t('work.move.hierarchy.leavesParent', { key: ticket.parent?.key ?? '' })}{ticket.childSummary?.total ? ` ${t('work.move.hierarchy.childrenStay')}` : ''}</p>
        ) : needMode ? (
          <fieldset disabled={busy}>
            <legend>{t('work.move.hierarchy')}</legend>
            <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
            <label style={checkRow}><input style={checkInput} type="radio" name="move-mode" checked={mode === 'SUBTREE'} onChange={() => setMode('SUBTREE')} />{t('work.move.hierarchy.subtree')}</label>
            <label style={checkRow}><input style={checkInput} type="radio" name="move-mode" checked={mode === 'DETACH'} onChange={() => setMode('DETACH')} />{t('work.move.hierarchy.detach')}</label>
            </div>
          </fieldset>
        ) : null}
        {droppedLabels.length > 0 ? <p className="hint">{t('work.move.labelsDropped', { names: droppedLabels.map((need) => need.name).join(', ') })}</p> : null}
        {asked.map((need) => (
          <Field key={needKey(need)} label={`${needLabel(t, need)}${need.kind === 'status' && (need.ticketKeys?.length ?? 0) > 1 ? ` (${need.ticketKeys?.join(', ')})` : ''}`}>
            <Select value={choices[needKey(need)] ?? ''} disabled={busy} onChange={(event) => setChoices({ ...choices, [needKey(need)]: event.target.value })}>
              <option value="" disabled>{t('work.move.choose')}</option>
              {need.options.map((option) => <option key={option.id ?? option.name ?? NONE} value={optionValue(need, option)}>{optionText(t, need, option)}</option>)}
            </Select>
          </Field>
        ))}
        {plan && plan.loss.length > 0 ? (
          <div role="group" aria-label={t('work.move.loss')}>
            <p>{t('work.move.loss')}</p>
            <ul>{plan.loss.map((item, index) => <li key={`${item.kind}-${index}`}>{t(`work.move.loss.${item.kind}` as MessageKey)}{item.name ? `: ${item.name}` : ''}{plan.tickets.length > 1 ? ` (${item.ticketKey})` : ''}</li>)}</ul>
            <label style={checkRow}><input style={checkInput} type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />{t('work.move.acknowledge')}</label>
          </div>
        ) : null}
        {plan && plan.notes.includes('channel_cleared') ? <p className="hint">{t('work.move.channelCleared')}</p> : null}
        {error ? <p className="form-error" role="alert">{t(error)}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={onClose}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" disabled={busy || !complete}>{busy ? t('work.move.submitting') : t('work.move.submit')}</Button>
        </div>
      </form>
    </Dialog>
  )
}

function needKey(need: MoveNeed) { return `${need.kind}:${need.sourceId ?? ''}` }
function optionValue(need: MoveNeed, option: { id: string | null; name: string }) { return option.id ?? (need.kind === 'estimate' || need.kind === 'assignee' ? option.name : NONE) }
function optionText(t: ReturnType<typeof useI18n>['t'], need: MoveNeed, option: { id: string | null; name: string }) {
  if (need.kind === 'estimate' || need.kind === 'assignee') return t(`work.move.option.${option.name}` as MessageKey)
  return option.id ? option.name : t('work.move.option.none')
}
function needLabel(t: ReturnType<typeof useI18n>['t'], need: MoveNeed) {
  return t(`work.move.need.${need.kind}` as MessageKey, { name: need.name })
}

function buildBody(ticket: Ticket, target: string, mode: 'SUBTREE' | 'DETACH' | '', needs: MoveNeed[], choices: Record<string, string>, acknowledged: boolean) {
  const body: import('@penfii/contracts').MoveTicketInput = { targetProjectId: target, expectedRevision: ticket.revisionNo, hierarchyMode: mode || undefined, acknowledgeLoss: acknowledged }
  for (const need of needs) {
    const value = choices[needKey(need)]
    if (need.kind === 'status' && need.sourceId) body.statusMap = { ...body.statusMap, [need.sourceId]: value }
    if (need.kind === 'type' && need.sourceId) body.typeMap = { ...body.typeMap, [need.sourceId]: value === NONE ? null : value }
    if (need.kind === 'label' && need.sourceId) body.labelMap = { ...body.labelMap, [need.sourceId]: value === NONE ? null : value }
    if (need.kind === 'estimate') body.estimate = value as 'CLEAR' | 'KEEP_VALUE'
    if (need.kind === 'assignee') body.assignee = 'CLEAR'
  }
  return body
}
