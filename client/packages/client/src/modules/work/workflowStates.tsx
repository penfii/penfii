import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router'
import type { WorkflowDefinition, WorkflowDraftBody } from '@penfii/api-client'
import type { ProjectBoard, WorkflowState } from '@penfii/contracts'
import { api } from '../../api'
import { Badge, Button, Dialog, Field } from '../../design/ui'
import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { SHORT_NAME_MAX } from '../../ui/fieldLimits'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { ResizablePanel } from '../../shell/ResizablePanel'
import { errorCode, errorDetails } from './ticketModel'
import { refreshOwn } from '../../data/ownWrites'
import { noAnswer } from '../../ui/lostAnswer'

/*
 * The States tab of the Workflow editor (PFI-126). A State change is an immediate, version-checked command, as it was in the
 * Work screen's Workflow panel: Save applies it and the Board shows it at once. Only transitions, the mode and rules are a
 * draft. What is typed into a State and not saved yet is kept here, so leaving the editor can ask about it.
 */

export const CATEGORIES: WorkflowState['category'][] = ['NOT_STARTED', 'IN_PROGRESS', 'DONE', 'CANCELED']

export type StateEdit = { name: string; category: WorkflowState['category'] }
export type StateEdits = Record<string, StateEdit>

export const stateChanged = (state: WorkflowState, edit: StateEdit | undefined): boolean =>
  edit !== undefined && (edit.name.trim() !== state.name || edit.category !== state.category)

/**
 * Whether another State has this name, as a person reads it: two "Todo" columns cannot be told apart (PFI-258). The API
 * accepts them, so States that already share a name stay as they are until one is renamed.
 */
export function nameTaken(states: WorkflowState[], name: string, own?: WorkflowState): boolean {
  const key = (value: string) => value.trim().toLowerCase()
  if (own && key(own.name) === key(name)) return false
  return key(name) !== '' && states.some((state) => state.id !== own?.id && key(state.name) === key(name))
}

/** The ids of States that hold an edit which differs from what is saved. */
export function dirtyStates(states: WorkflowState[], edits: StateEdits): string[] {
  return states.filter((state) => stateChanged(state, edits[state.id])).map((state) => state.id)
}

/** Why a State cannot be deleted, from what the editor already knows; the server decides in the end. */
export type DeleteBlock = { kind: 'initial' } | { kind: 'lastCategory'; category: WorkflowState['category'] } | { kind: 'tickets'; count: number }

export function deleteBlock(state: WorkflowState, states: WorkflowState[], tickets: number): DeleteBlock | null {
  if (state.isInitial) return { kind: 'initial' }
  if ((state.category === 'NOT_STARTED' || state.category === 'DONE') && states.filter((item) => item.category === state.category).length === 1) return { kind: 'lastCategory', category: state.category }
  if (tickets > 0) return { kind: 'tickets', count: tickets }
  return null
}

/** The Board's ticket count of every State, as the Board counts it (what the person can see). */
export function ticketCounts(board: ProjectBoard | undefined): Map<string, number> {
  return new Map<string, number>((board?.columns ?? []).flatMap((column) => column.stateIds.map((id) => [id, column.ticketCount] as const)))
}

/** How many draft transitions point at a State (they would be dangling after it is deleted). */
export function draftTransitionsAt(body: WorkflowDraftBody | null, stateId: string): number {
  return (body?.transitions ?? []).filter((item) => item.fromStatusId === stateId || item.toStatusId === stateId).length
}

/** The commands of the States tab. Each one is checked against the workflow version the editor last read. */
export function useStateCommands({ projectId, onDone, onForbidden }: { projectId: string; onDone: (previousVersion: number) => void; onForbidden: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  function explain(cause: unknown): string {
    const code = errorCode(cause)
    if (code === 'workflow_version_conflict') return t('workflow.error.conflict')
    if (code === 'state_name_taken') return t('wfe.states.nameTaken')
    if (code === 'state_in_use') {
      const tickets = errorDetails(cause).tickets
      return typeof tickets === 'number' ? t('wfe.states.inUse', { count: tickets }) : t('workflow.error.inUseCategory')
    }
    if (code === 'workflow_requires_initial') return t('workflow.error.initial')
    if (code === 'workflow_requires_done') return t('workflow.error.needDone')
    if (code === 'workflow_requires_not_started') return t('workflow.error.needNotStarted')
    if (code === 'validation_failed' || code === 'validation') return t('workflow.error.name')
    return t(noAnswer(cause) ? 'lost.done' : 'workflow.error.generic')
  }

  /** Runs one change; the workflow and the Board are read again either way, so the screen matches the server. */
  async function run(action: (expected: number) => Promise<unknown>): Promise<boolean> {
    if (busy) return false
    setBusy(true)
    setError('')
    let ok = false
    // The version is read when the command runs: the one before it in a row has just moved it.
    const version = queryClient.getQueryData<WorkflowDefinition>(queryKeys.projectWorkflow(projectId))?.version ?? 0
    try {
      await action(version)
      ok = true
    } catch (cause) {
      if (errorCode(cause) === 'forbidden' || errorCode(cause) === 'project_archived') onForbidden()
      else setError(explain(cause))
    } finally {
      await refreshOwn(queryClient, [queryKeys.projectWorkflow(projectId), queryKeys.projectBoard(projectId)])
      setBusy(false)
    }
    if (ok) onDone(version)
    return ok
  }

  return {
    busy,
    error,
    clearError: () => setError(''),
    save: (id: string, change: { name?: string; category?: WorkflowState['category']; isInitial?: boolean }) => run((expected) => api.updateWorkflowState(projectId, id, { expectedWorkflowVersion: expected, ...change })),
    add: (name: string, category: WorkflowState['category'], states: WorkflowState[]) => {
      const position = states.reduce((max, state) => Math.max(max, state.position), -1) + 1
      return run((expected) => api.createWorkflowState(projectId, { expectedWorkflowVersion: expected, name, category, position }))
    },
    remove: (id: string) => run((expected) => api.deleteWorkflowState(projectId, id, expected)),
    swap: (a: WorkflowState, b: WorkflowState, step: -1 | 1) =>
      run(async (expected) => {
        // Two small changes in a row: the second uses the version the first returned.
        const first = await api.updateWorkflowState(projectId, a.id, { expectedWorkflowVersion: expected, position: b.position === a.position ? b.position + step : b.position })
        await api.updateWorkflowState(projectId, b.id, { expectedWorkflowVersion: first.version, position: a.position })
      }),
  }
}

export type StateCommands = ReturnType<typeof useStateCommands>

export const sortStates = (states: WorkflowState[]) => [...states].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))

// ---- The list --------------------------------------------------------------------------------------------------------

export function StatesList({ states, counts, selectedId, edits, manage, commands, onSelect }: { states: WorkflowState[]; counts: Map<string, number>; selectedId: string | null; edits: StateEdits; manage: boolean; commands: StateCommands; onSelect: (id: string | null) => void }) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [category, setCategory] = useState<WorkflowState['category']>('IN_PROGRESS')
  const taken = nameTaken(states, name)
  async function add(event: FormEvent) {
    event.preventDefault()
    // A name over the limit stays as typed; the person is taken to it (PFI-139).
    if (focusFirstOver(event.currentTarget)) return
    const trimmed = name.trim()
    if (!trimmed || taken || commands.busy) return
    if (await commands.add(trimmed, category, states)) setName('')
  }
  return (
    <section className="wfe-states">
      <p className="hint wfe-immediate" role="note">{t('wfe.states.immediate')}</p>
      <p className="hint">{t('workflow.lead')}</p>
      {commands.error ? <p className="board-error" role="alert">{commands.error}</p> : null}
      <ul className="wfe-rows wfe-state-rows" aria-label={t('wfe.tab.states')}>
        {states.map((state) => {
          const edit = edits[state.id]
          const unsaved = stateChanged(state, edit)
          return (
            <li key={state.id}>
              <button type="button" className={selectedId === state.id ? 'wfe-row wfe-state-row active' : 'wfe-row wfe-state-row'} aria-pressed={selectedId === state.id} aria-label={t('wfe.states.select', { name: state.name })} data-state-id={state.id} onClick={() => onSelect(selectedId === state.id ? null : state.id)}>
                <span className="wfe-row-name">{state.name}{unsaved ? <span className="hint"> · {t('wfe.states.unsaved')}</span> : null}</span>
                <span className="wfe-row-path">{t(`workflow.category.${state.category}` as MessageKey)}{state.isInitial ? ` · ${t('workflow.initial')}` : ''}</span>
                <span className="wfe-row-rules">{t('workflow.count', { count: counts.get(state.id) ?? 0 })}</span>
              </button>
            </li>
          )
        })}
      </ul>
      {manage ? (
        <form className="planning-form wfe-state-add" onSubmit={(event) => void add(event)}>
          <strong>{t('workflow.add')}</strong>
          <CountedInput aria-label={t('workflow.add.name')} placeholder={t('workflow.add.name')} value={name} limit={SHORT_NAME_MAX} aria-invalid={taken || undefined} aria-describedby={taken ? 'wfe-add-taken' : undefined} onChange={(event) => setName(event.target.value)} />
          {taken ? <small id="wfe-add-taken" className="field-error" role="alert">{t('wfe.states.nameTaken')}</small> : null}
          <label className="planning-target">
            <span>{t('workflow.add.category')}</span>
            <select value={category} onChange={(event) => setCategory(event.target.value as WorkflowState['category'])}>
              {CATEGORIES.map((item) => <option key={item} value={item}>{t(`workflow.category.${item}` as MessageKey)}</option>)}
            </select>
          </label>
          <small className="field-hint">{t('workflow.add.help')}</small>
          <Button type="submit" disabled={!name.trim() || taken || commands.busy}>{t('workflow.add.submit')}</Button>
        </form>
      ) : null}
    </section>
  )
}

// ---- The property panel ----------------------------------------------------------------------------------------------

const PANEL_MIN = 320
const PANEL_DEFAULT = 448
const PANEL_MAX = 640
const panelRoom = () => window.innerWidth - 448 - 76

export function StatePanel({
  projectId,
  workspaceId,
  state,
  states,
  count,
  edit,
  manage,
  commands,
  def,
  draft,
  focusName,
  onEdit,
  onClose,
  onRemoved,
  onMove,
}: {
  projectId: string
  workspaceId: string
  state: WorkflowState
  states: WorkflowState[]
  count: number
  edit: StateEdit | undefined
  manage: boolean
  commands: StateCommands
  def: WorkflowDefinition
  draft: WorkflowDraftBody | null
  /** Set when the panel was opened from a column's menu: the name takes the focus. */
  focusName: boolean
  onEdit: (id: string, next: StateEdit | undefined) => void
  onClose: () => void
  onRemoved: (id: string) => void
  onMove: (step: -1 | 1) => void
}) {
  const { t } = useI18n()
  // The question stays open until the State is gone: what the server refuses is read where the person is looking.
  const [asking, setAsking] = useState(false)
  const name = edit?.name ?? state.name
  const category = edit?.category ?? state.category
  const dirty = stateChanged(state, edit)
  const taken = nameTaken(states, name, state)
  const nameBox = useRef<HTMLInputElement>(null)
  const index = states.findIndex((item) => item.id === state.id)
  const block = deleteBlock(state, states, count)
  const categoryLocked = count > 0
  const transitions = def.transitions.filter((item) => item.fromStatusId === state.id || item.toStatusId === state.id)
  const draftCount = draftTransitionsAt(draft, state.id)
  const [asked, setAsked] = useState(false)
  // The automation rules bound to the transitions that go with the State: read only when the person asks to delete.
  const rules = useQuery({ ...queries.workflowStateRules(workspaceId, projectId, transitions.map((item) => item.id)), enabled: asked && manage && transitions.length > 0, retry: false })

  useEffect(() => {
    if (focusName) nameBox.current?.focus()
  }, [focusName, state.id])

  function setEdit(next: Partial<StateEdit>) {
    const merged = { name, category, ...next }
    onEdit(state.id, merged.name === state.name && merged.category === state.category ? undefined : merged)
  }

  async function save() {
    if (focusFirstOver(nameBox.current?.closest('.wfe-state-panel'))) return
    const change = { ...(name.trim() !== state.name ? { name: name.trim() } : {}), ...(category !== state.category ? { category } : {}) }
    if (!name.trim() || taken || Object.keys(change).length === 0) return
    if (await commands.save(state.id, change)) onEdit(state.id, undefined)
  }

  const question = [
    t('workflow.delete.confirm', { name: state.name }),
    t('wfe.states.delete.transitions', { count: transitions.length }),
    ...(transitions.length > 0 ? [rules.data === undefined ? t('wfe.states.delete.rulesMaybe') : t('wfe.states.delete.rules', { count: rules.data })] : []),
    t('wfe.states.delete.drafts', { count: draftCount }),
    // The counts on the screen leave these out, so a State that reads "0 tickets" may still be refused.
    t('wfe.states.delete.hidden'),
  ].join(' ')

  function askRemove() {
    setAsked(true)
    commands.clearError()
    setAsking(true)
  }

  async function remove() {
    if (await commands.remove(state.id)) {
      setAsking(false)
      onRemoved(state.id)
    }
  }

  const blockText = block === null ? null
    : block.kind === 'initial' ? t('wfe.states.block.initial')
    : block.kind === 'lastCategory' ? t('wfe.states.block.last', { category: t(`workflow.category.${block.category}` as MessageKey) })
    : t('wfe.states.block.tickets', { count: block.count })
  const off = !manage

  return (
    <ResizablePanel className="wfe-editor wfe-state-panel" ariaLabel={t('wfe.states.panel')} label={t('wfe.editor.resize')} resetLabel={t('layout.resetWidth')} name="workflowEditor" min={PANEL_MIN} max={PANEL_MAX} fallback={PANEL_DEFAULT} room={panelRoom}>
      <div className="wfe-editor-head">
        <h3>{state.name}</h3>
        <Button variant="ghost" onClick={onClose}>{t('wfe.states.back')}</Button>
      </div>
      <Field label={t('wfe.name')} error={taken ? t('wfe.states.nameTaken') : undefined} limit={{ value: name, max: SHORT_NAME_MAX }}>
        <input ref={nameBox} aria-label={t('workflow.rename', { name: state.name })} value={name} disabled={off} onChange={(event) => { setEdit({ name: event.target.value }); commands.clearError() }} />
      </Field>
      <label className="field">
        <span>{t('wfe.states.category')}</span>
        <select aria-label={t('workflow.category', { name: state.name })} value={category} disabled={off || categoryLocked} aria-describedby={categoryLocked ? 'wfe-category-why' : undefined} onChange={(event) => setEdit({ category: event.target.value as WorkflowState['category'] })}>
          {CATEGORIES.map((item) => <option key={item} value={item}>{t(`workflow.category.${item}` as MessageKey)}</option>)}
        </select>
        {categoryLocked ? <small id="wfe-category-why" className="field-hint">{t('wfe.states.category.locked', { count: count })}</small> : null}
      </label>
      <p className="hint">{t('workflow.count', { count: count })}{state.isInitial ? <> · <Badge tone="accent">{t('workflow.initial')}</Badge></> : null}</p>
      {manage ? (
        <>
          <div className="planning-actions wfe-state-actions">
            <Button type="button" disabled={commands.busy || !dirty || !name.trim() || taken} onClick={() => void save()}>{t('workflow.save')}</Button>
            <Button type="button" variant="ghost" disabled={commands.busy || !dirty} onClick={() => onEdit(state.id, undefined)}>{t('workflow.cancel')}</Button>
            <Button type="button" variant="ghost" disabled={commands.busy || index <= 0} aria-label={t('workflow.up', { name: state.name })} onClick={() => onMove(-1)}>↑</Button>
            <Button type="button" variant="ghost" disabled={commands.busy || index === states.length - 1} aria-label={t('workflow.down', { name: state.name })} onClick={() => onMove(1)}>↓</Button>
            {!state.isInitial && state.category === 'NOT_STARTED' ? <Button type="button" variant="secondary" disabled={commands.busy} onClick={() => void commands.save(state.id, { isInitial: true })}>{t('workflow.makeInitial')}</Button> : null}
          </div>
          <div className="wfe-state-delete">
            {blockText ? (
              <p className="hint" role="note">
                {blockText}
                {block?.kind === 'tickets' ? <> <Link to={`/w/${workspaceId}/search?tab=ticket&state=${state.id}`}>{t('wfe.states.block.view')}</Link></> : null}
              </p>
            ) : null}
            <Button type="button" variant="danger" disabled={commands.busy || block !== null} aria-label={`${t('workflow.delete')} ${state.name}`} onClick={askRemove}>{t('workflow.delete')}</Button>
          </div>
        </>
      ) : null}
      <Dialog open={asking} title={t('workflow.delete')} onClose={() => setAsking(false)}>
        <p className="confirm-body">{question}</p>
        <div className="dialog-actions">
          {commands.error ? <p className="board-error" role="alert">{commands.error}</p> : null}
          <Button type="button" variant="secondary" data-autofocus onClick={() => setAsking(false)}>{t('goBack')}</Button>
          <Button type="button" variant="danger" disabled={commands.busy} onClick={() => void remove()}>{t('workflow.delete')}</Button>
        </div>
      </Dialog>
    </ResizablePanel>
  )
}
