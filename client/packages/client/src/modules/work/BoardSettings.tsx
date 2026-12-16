import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useParams } from 'react-router'
import type { BoardColumn, ProjectBoard, WorkflowState } from '@penfii/contracts'
import { api } from '../../api'
import { Badge, Button, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'
import { errorCode, errorDetails } from './ticketModel'
import { clearProjectDrafts, draftKey, hasProjectDrafts, readDraft, writeDraft } from './workflowDrafts'
import { refreshOwn } from './ownWrites'

const CATEGORIES: WorkflowState['category'][] = ['NOT_STARTED', 'IN_PROGRESS', 'DONE', 'CANCELED']

type StateDraft = { name: string; category: WorkflowState['category'] }

/**
 * The Project's Workflow and its States. A State is one Board column, in Workflow order. Anyone who can see the Board
 * reads the list; only a project admin changes it. The server keeps the Workflow valid (an initial State, a Done State, no
 * State left with tickets). Unsaved edits are kept while the popover closes by itself and come back when it opens again
 * (see `workflowUi`). `focusStateId` is a State opened from its column's menu: it is scrolled to and marked.
 */
export function BoardSettings({ projectId, board, focusStateId = null }: { projectId: string; board: ProjectBoard; focusStateId?: string | null }) {
  const { t } = useI18n()
  const { workspaceId } = useParams()
  const location = useLocation()
  const queryClient = useQueryClient()
  const [error, setError] = useState('')
  const manage = board.canManageWorkflow
  const newKey = draftKey.newState(projectId)
  const [restored] = useState(() => manage && hasProjectDrafts(projectId))
  const [name, setNameState] = useState(() => readDraft<StateDraft>(newKey)?.name ?? '')
  const [category, setCategoryState] = useState<WorkflowState['category']>(() => readDraft<StateDraft>(newKey)?.category ?? 'IN_PROGRESS')
  const remember = (next: StateDraft) => writeDraft(newKey, next.name.trim() === '' ? undefined : next)
  const setName = (value: string) => { setNameState(value); remember({ name: value, category }) }
  const setCategory = (value: WorkflowState['category']) => { setCategoryState(value); remember({ name, category: value }) }
  const states = [...board.states].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
  // Deleting a State also deletes the transitions that start or end in it: the confirmation says how many.
  const definition = useQuery({ ...queries.projectWorkflow(projectId), enabled: manage })
  const transitionsOf = (stateId: string) => (definition.data?.transitions ?? []).filter((item) => item.fromStatusId === stateId || item.toStatusId === stateId).length
  const counts = new Map<string, number>(board.columns.flatMap((column: BoardColumn) => column.stateIds.map((id) => [id, column.ticketCount] as const)))

  function explain(cause: unknown): string {
    const code = errorCode(cause)
    if (code === 'workflow_version_conflict') return t('workflow.error.conflict')
    if (code === 'forbidden') {
      // The right to manage is gone: nothing typed here can be saved any more.
      clearProjectDrafts(projectId)
      return t('workflow.error.forbidden')
    }
    if (code === 'state_in_use') {
      const tickets = errorDetails(cause).tickets
      return typeof tickets === 'number' ? t('workflow.error.inUse', { count: String(tickets) }) : t('workflow.error.inUseCategory')
    }
    if (code === 'workflow_requires_initial') return t('workflow.error.initial')
    if (code === 'workflow_requires_done') return t('workflow.error.needDone')
    if (code === 'workflow_requires_not_started') return t('workflow.error.needNotStarted')
    if (code === 'validation_failed' || code === 'validation') return t('workflow.error.name')
    return t('workflow.error.generic')
  }

  /** Runs a change; the Board is reloaded either way so the columns match the server. */
  const change = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onError: (cause) => setError(explain(cause)),
    onSettled: () => refreshOwn(queryClient, [queryKeys.projectBoard(projectId)]),
  })
  const busy = change.isPending
  function run(action: () => Promise<unknown>): Promise<boolean> {
    setError('')
    return change.mutateAsync(action).then(() => true, () => false)
  }

  async function add(event: FormEvent) {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed || busy) return
    const position = states.reduce((max, state) => Math.max(max, state.position), -1) + 1
    const ok = await run(() => api.createWorkflowState(projectId, { expectedWorkflowVersion: board.workflowVersion, name: trimmed, category, position }))
    if (ok) {
      writeDraft(newKey, undefined)
      setNameState('')
    }
  }

  function swap(index: number, step: -1 | 1) {
    const a = states[index]
    const b = states[index + step]
    if (!a || !b) return
    void run(async () => {
      // Two small changes in a row: the second uses the version the first returned.
      const first = await api.updateWorkflowState(projectId, a.id, { expectedWorkflowVersion: board.workflowVersion, position: b.position === a.position ? b.position + step : b.position })
      await api.updateWorkflowState(projectId, b.id, { expectedWorkflowVersion: first.version, position: a.position })
    })
  }

  return (
    <div className="board-settings">
      <p className="hint">{t('workflow.lead')}</p>
      {workspaceId ? <Link className="btn btn-secondary wfe-open" to={`/w/${workspaceId}/projects/${projectId}/workflow`} state={{ returnTo: `${location.pathname}${location.search}` }}>{t('wfe.open')} <span aria-hidden="true">→</span></Link> : null}
      {restored ? <p className="hint workflow-restored" role="status">{t('workflow.restored')}</p> : null}
      {!manage ? <p className="board-note" role="note">{t('workflow.readOnly')}</p> : null}
      {error ? <p className="board-error" role="alert">{error}</p> : null}
      <ul className="planning-list workflow-list" aria-label={t('workflow.title')}>
        {states.map((state, index) => (
          <StateRow
            key={`${state.id}:${state.name}:${state.category}`}
            projectId={projectId}
            focused={state.id === focusStateId}
            state={state}
            count={counts.get(state.id) ?? 0}
            transitions={transitionsOf(state.id)}
            manage={manage}
            busy={busy}
            first={index === 0}
            last={index === states.length - 1}
            onSave={(change) => run(() => api.updateWorkflowState(projectId, state.id, { expectedWorkflowVersion: board.workflowVersion, ...change })).then((ok) => {
              // The result belongs to this State's edit, also when the popover was closed meanwhile.
              if (ok && (change.name !== undefined || change.category !== undefined)) writeDraft(draftKey.state(projectId, state.id), undefined)
              return ok
            })}
            onMove={(step) => swap(index, step)}
            onDelete={() => run(() => api.deleteWorkflowState(projectId, state.id, board.workflowVersion))}
          />
        ))}
      </ul>
      {manage ? (
        <form className="planning-form" onSubmit={(event) => void add(event)}>
          <strong>{t('workflow.add')}</strong>
          <input aria-label={t('workflow.add.name')} placeholder={t('workflow.add.name')} value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          <label className="planning-target">
            <span>{t('workflow.add.category')}</span>
            <select value={category} onChange={(event) => setCategory(event.target.value as WorkflowState['category'])}>
              {CATEGORIES.map((item) => (
                <option key={item} value={item}>{t(`workflow.category.${item}` as MessageKey)}</option>
              ))}
            </select>
          </label>
          <small className="field-hint">{t('workflow.add.help')}</small>
          <Button type="submit" disabled={!name.trim() || busy}>{t('workflow.add.submit')}</Button>
        </form>
      ) : null}
    </div>
  )
}

function StateRow({
  projectId,
  focused,
  state,
  count,
  transitions,
  manage,
  busy,
  first,
  last,
  onSave,
  onMove,
  onDelete,
}: {
  projectId: string
  focused: boolean
  state: WorkflowState
  count: number
  /** How many transitions start or end in this State. */
  transitions: number
  manage: boolean
  busy: boolean
  first: boolean
  last: boolean
  onSave: (change: { name?: string; category?: WorkflowState['category']; isInitial?: boolean }) => Promise<boolean>
  onMove: (step: -1 | 1) => void
  onDelete: () => Promise<boolean>
}) {
  const { t } = useI18n()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const key = draftKey.state(projectId, state.id)
  const kept = manage ? readDraft<StateDraft>(key) : undefined
  const [name, setNameState] = useState(kept?.name ?? state.name)
  const [category, setCategoryState] = useState(kept?.category ?? state.category)
  const dirty = name.trim() !== state.name || category !== state.category
  const remember = (next: StateDraft) => writeDraft(key, next.name.trim() !== state.name || next.category !== state.category ? next : undefined)
  const setName = (value: string) => { setNameState(value); remember({ name: value, category }) }
  const setCategory = (value: WorkflowState['category']) => { setCategoryState(value); remember({ name, category: value }) }
  const row = useRef<HTMLLIElement>(null)
  // Opened from this State's column: scrolled into view, marked, and focused where it can be changed.
  useEffect(() => {
    if (!focused) return
    row.current?.scrollIntoView?.({ block: 'nearest' })
    ;(row.current?.querySelector<HTMLElement>('input') ?? row.current)?.focus()
  }, [focused])
  return (
    <li ref={row} className={focused ? 'planning-item workflow-item is-focus' : 'planning-item workflow-item'} data-state-id={state.id} tabIndex={focused && !manage ? -1 : undefined}>
      {manage ? (
        <>
          <div className="planning-item-main">
            <input aria-label={t('workflow.rename', { name: state.name })} value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
            <select aria-label={t('workflow.category', { name: state.name })} value={category} onChange={(event) => setCategory(event.target.value as WorkflowState['category'])}>
              {CATEGORIES.map((item) => (
                <option key={item} value={item}>{t(`workflow.category.${item}` as MessageKey)}</option>
              ))}
            </select>
            <small>{t('workflow.count', { count: String(count) })}</small>
            {state.isInitial ? <Badge tone="accent">{t('workflow.initial')}</Badge> : null}
          </div>
          <div className="planning-actions">
            <Button type="button" variant="ghost" disabled={busy || first} aria-label={t('workflow.up', { name: state.name })} onClick={() => onMove(-1)}>↑</Button>
            <Button type="button" variant="ghost" disabled={busy || last} aria-label={t('workflow.down', { name: state.name })} onClick={() => onMove(1)}>↓</Button>
            {dirty ? <Button type="button" variant="secondary" disabled={busy || !name.trim()} onClick={() => void onSave({ ...(name.trim() !== state.name ? { name: name.trim() } : {}), ...(category !== state.category ? { category } : {}) })}>{t('workflow.save')}</Button> : null}
            {dirty ? <Button type="button" variant="ghost" disabled={busy} onClick={() => { writeDraft(key, undefined); setNameState(state.name); setCategoryState(state.category) }}>{t('workflow.cancel')}</Button> : null}
            {!state.isInitial && state.category === 'NOT_STARTED' ? <Button type="button" variant="ghost" disabled={busy} onClick={() => void onSave({ isInitial: true })}>{t('workflow.makeInitial')}</Button> : null}
            <Button type="button" variant="ghost" disabled={busy} aria-label={`${t('workflow.delete')} ${state.name}`} onClick={() => {
              void confirm({ title: t('workflow.delete'), body: transitions > 0 ? `${t('workflow.delete.confirm', { name: state.name })} ${t('workflow.delete.transitions', { count: String(transitions) })}` : t('workflow.delete.confirm', { name: state.name }), confirmLabel: t('workflow.delete') }).then((ok) => {
                if (ok) void onDelete()
              })
            }}>{t('workflow.delete')}</Button>
          </div>
        </>
      ) : (
        <div className="planning-item-main">
          <strong>{state.name}</strong>
          <Badge tone="neutral">{t(`workflow.category.${state.category}` as MessageKey)}</Badge>
          <small>{t('workflow.count', { count: String(count) })}</small>
          {state.isInitial ? <Badge tone="accent">{t('workflow.initial')}</Badge> : null}
        </div>
      )}
      {confirmDialog}
    </li>
  )
}
