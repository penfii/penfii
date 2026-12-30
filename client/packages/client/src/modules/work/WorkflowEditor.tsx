import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation } from 'react-router'
import type { WorkflowDefinition, WorkflowDraftBody, WorkflowDraftTransition, WorkflowRule, WorkflowValidation } from '@penfii/api-client'
import type { WorkflowState } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog, Field } from '../../design/ui'
import { isArchived } from '../spaces/lifecycle'
import { useChartScale } from '../../ui/chartScale'
import { SHORT_NAME_MAX } from '../../ui/fieldLimits'
import { noAnswer } from '../../ui/lostAnswer'
import { notify } from '../../design/notices'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { QueryError, lostRead } from '../../ui/QueryError'
import { UnsavedBlocker, type UnsavedCopy } from '../../ui/UnsavedBlocker'
import { ResizablePanel } from '../../shell/ResizablePanel'
import { errorCode, errorDetails } from './ticketModel'
import { StatePanel, StatesList, dirtyStates, sortStates, ticketCounts, useStateCommands, nameTaken, type StateEdits, type StateEdit } from './workflowStates'
import { MOBILE_MAX_WIDTH, STACKED_MAX_WIDTH } from '../../design/layout'
import { markOwnRefresh, refreshOwn } from '../../data/ownWrites'
import {
  FIELD_RULE_FIELDS, HIERARCHY_KINDS, fieldRule, isValueless, opsFor, INPUT_FIELDS, PRIORITY_VALUES, RESTRICT_KINDS,
  bodyOf, deadEnds, exitTransitions, inGroup, issuesFor, layoutStates, newTransition, ruleCounts, sameBody, withGroup,
} from './workflowEditorModel'

/*
 * The Workflow editor (PFI-063): the Project's transition mode and transitions, edited as a draft and applied in one step.
 * The draft is kept on the server for the admin who made it. Applying asks the server to validate the whole definition, shows
 * what it would change, and goes through only when every warning is acknowledged and the version is still the one edited.
 * A stale version never overwrites: the latest definition is shown and the person chooses to keep their edits on top of it
 * or to load it. States stay instant commands in the Work screen's Workflow panel.
 */

type Tab = 'states' | 'transitions' | 'settings'
type View = 'list' | 'graph'
type EditorEntry = { returnTo?: string; stateId?: string; columnFocus?: string }

function useWidth(max: number): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== 'function') return () => undefined
      const list = window.matchMedia(`(max-width: ${String(max)}px)`)
      list.addEventListener('change', onChange)
      return () => list.removeEventListener('change', onChange)
    },
    () => (typeof window.matchMedia === 'function' ? window.matchMedia(`(max-width: ${String(max)}px)`).matches : false),
    () => false,
  )
}
const LEAVE_COPY: UnsavedCopy = { title: 'wfe.leave.title', body: 'wfe.leave.body', keep: 'wfe.leave.keep', leave: 'wfe.leave.confirm', saveAndLeave: 'wfe.leave.save' }

export function WorkflowEditor(props: Parameters<typeof WorkflowEditorBody>[0]) {
  // The screen's texts are a catalog part (`workflowEditor`): nothing is drawn until they are in.
  return <CatalogPart name="workflowEditor"><WorkflowEditorBody {...props} /></CatalogPart>
}

function WorkflowEditorBody({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const location = useLocation()
  const definition = useQuery(queries.projectWorkflow(projectId))
  const def = definition.data
  const [body, setBody] = useState<WorkflowDraftBody | null>(null)
  const [saved, setSaved] = useState<WorkflowDraftBody | null>(null)
  const [baseVersion, setBaseVersion] = useState(0)
  const entry = (location.state as EditorEntry | null) ?? {}
  const board = useQuery(queries.projectBoard(projectId))
  // An archived Project takes no change of its workflow, whatever the person's role is: the editor is read-only and says why (PFI-156).
  const space = useQuery(queries.space(workspaceId))
  const archived = isArchived(space.data?.projects.find((project) => project.id === projectId))
  const [tab, setTab] = useState<Tab>('states')
  const [view, setView] = useState<View>('list')
  const [selected, setSelected] = useState<number | null>(null)
  const [stateId, setStateId] = useState<string | null>(entry.stateId ?? null)
  const [focusName, setFocusName] = useState(entry.stateId !== undefined)
  const [edits, setEdits] = useState<StateEdits>({})
  // The right to edit went while the page was open: nothing more is sent (PFI-126).
  const [locked, setLocked] = useState(false)
  const stacked = useWidth(STACKED_MAX_WIDTH)
  const phone = useWidth(MOBILE_MAX_WIDTH)
  const [restored, setRestored] = useState(false)
  const [draftNote, setDraftNote] = useState<'saved' | 'failed' | 'lost' | null>(null)
  const [savingDraft, setSavingDraft] = useState(false)
  const [review, setReview] = useState<Review | null>(null)
  const [conflict, setConflict] = useState<WorkflowDefinition | null>(null)
  const from = entry.returnTo
  const back = typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') ? from : `/w/${workspaceId}/projects/${projectId}/work`
  const backState = entry.columnFocus ? { columnFocus: entry.columnFocus } : undefined

  // Once: start from the admin's saved draft, else from what is applied.
  const started = useRef(false)
  useEffect(() => {
    if (!def || started.current) return
    started.current = true
    const stored = bodyOf(def)
    if (def.canManage && def.draft) {
      setBody(def.draft.body)
      setSaved(def.draft.body)
      setBaseVersion(def.draft.baseVersion)
      setRestored(!sameBody(def.draft.body, stored))
    } else {
      setBody(stored)
      setSaved(stored)
      setBaseVersion(def.version)
    }
  }, [def])

  const stored = useMemo(() => (def ? bodyOf(def) : null), [def])
  const changed = body !== null && stored !== null && !sameBody(body, stored)
  const draftUnsaved = body !== null && saved !== null && !sameBody(body, saved)
  const manage = def?.canManage === true && !locked
  const states = useMemo(() => sortStates(def?.states ?? []), [def?.states])
  const stateDirty = dirtyStates(states, edits)
  const unsaved = draftUnsaved || stateDirty.length > 0
  const counts = useMemo(() => ticketCounts(board.data), [board.data])

  useEffect(() => {
    if (!unsaved) return
    const ask = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', ask)
    return () => window.removeEventListener('beforeunload', ask)
  }, [unsaved])

  const update = useCallback((next: (current: WorkflowDraftBody) => WorkflowDraftBody) => {
    setDraftNote(null)
    setBody((current) => (current ? next(current) : current))
  }, [])
  const setTransition = (index: number, patch: Partial<WorkflowDraftTransition>) =>
    update((current) => ({ ...current, transitions: current.transitions.map((item, i) => (i === index ? { ...item, ...patch } : item)) }))

  const saveDraft = useCallback(async (): Promise<boolean> => {
    if (!body || savingDraft) return false
    setSavingDraft(true)
    try {
      await api.saveWorkflowDraft(projectId, baseVersion, body)
      setSaved(body)
      setDraftNote('saved')
      return true
    } catch (cause) {
      if (editingEnded(errorCode(cause))) setLocked(true)
      else setDraftNote(noAnswer(cause) ? 'lost' : 'failed')
      return false
    } finally {
      setSavingDraft(false)
    }
  }, [body, baseVersion, projectId, savingDraft])

  async function discard() {
    if (!stored) return
    setBody(stored)
    setSaved(stored)
    setBaseVersion(def?.version ?? baseVersion)
    setSelected(null)
    setRestored(false)
    setDraftNote(null)
    try {
      await api.deleteWorkflowDraft(projectId)
    } catch {
      // The local edits are gone either way; a stale draft is replaced by the next save.
    }
  }

  async function adopt(latest: WorkflowDefinition, keepEdits: boolean) {
    queryClient.setQueryData(queryKeys.projectWorkflow(projectId), latest)
    setBaseVersion(latest.version)
    setConflict(null)
    if (!keepEdits) {
      const next = bodyOf(latest)
      setBody(next)
      setSaved(next)
      setSelected(null)
      try {
        await api.deleteWorkflowDraft(projectId)
      } catch {
        // See discard().
      }
    }
  }

  async function open(checked: WorkflowDraftBody | null = body) {
    if (!checked) return
    setReview({ state: 'checking', report: null, acknowledged: new Set(), applying: false, failed: false })
    try {
      const report = await api.validateWorkflow(projectId, checked)
      setReview({ state: 'ready', report, acknowledged: new Set(), applying: false, failed: false })
    } catch {
      setReview({ state: 'ready', report: null, acknowledged: new Set(), applying: false, failed: true })
    }
  }

  async function apply() {
    if (!body || !review?.report || review.applying) return
    setReview({ ...review, applying: true, failed: false })
    try {
      const applied = await api.applyWorkflow(projectId, baseVersion, body, [...review.acknowledged])
      queryClient.setQueryData(queryKeys.projectWorkflow(projectId), applied)
      // The answer is the workflow after this write; the Board is read again.
      markOwnRefresh(queryClient, [queryKeys.projectWorkflow(projectId)])
      void refreshOwn(queryClient, [queryKeys.projectBoard(projectId)])
      const next = bodyOf(applied)
      setBody(next)
      setSaved(next)
      setBaseVersion(applied.version)
      setSelected(null)
      setRestored(false)
      setReview(null)
      notify({ kind: 'success', message: t('wfe.applied') })
    } catch (cause) {
      const code = errorCode(cause)
      if (editingEnded(code)) {
        setReview(null)
        setLocked(true)
        return
      }
      if (code === 'workflow_version_conflict') {
        const latest = errorDetails(cause).current as WorkflowDefinition | undefined
        setReview(null)
        if (latest) setConflict(latest)
        return
      }
      if (code === 'workflow_invalid' || code === 'workflow_warnings_unacknowledged') {
        // The server saw something the check did not (another change landed): check again.
        void open()
        return
      }
      setReview((current) => (current ? { ...current, applying: false, failed: noAnswer(cause) ? 'lost' : true } : current))
    }
  }

  const carried = useCallback((previous: number) => {
    // A State command moves the workflow version. The draft follows it when it was based on the version before, so its
    // content stays and a later Apply still checks against what is stored (PFI-126).
    const latest = queryClient.getQueryData<WorkflowDefinition>(queryKeys.projectWorkflow(projectId))
    if (latest) setBaseVersion((current) => (current === previous ? latest.version : current))
  }, [queryClient, projectId])
  const commands = useStateCommands({ projectId, onDone: carried, onForbidden: () => setLocked(true) })
  const setStateEdit = useCallback((id: string, next: StateEdit | undefined) => {
    setEdits((current) => {
      const { [id]: _gone, ...rest } = current
      return next === undefined ? rest : { ...rest, [id]: next }
    })
  }, [])
  /** Leaving with "save first": the State edits are saved (each is a command), then the draft. */
  const saveEverything = useCallback(async (): Promise<boolean> => {
    if (locked) return false
    // The names as they are after the saves made so far, so two edits cannot both take one.
    let named = states
    for (const id of stateDirty) {
      const target = states.find((item) => item.id === id)
      const edit = edits[id]
      if (!target || !edit || !edit.name.trim() || nameTaken(named, edit.name, target)) return false
      named = named.map((item) => (item.id === id ? { ...item, name: edit.name.trim() } : item))
      const change = { ...(edit.name.trim() !== target.name ? { name: edit.name.trim() } : {}), ...(edit.category !== target.category ? { category: edit.category } : {}) }
      if (!(await commands.save(id, change))) return false
      setStateEdit(id, undefined)
    }
    return draftUnsaved ? saveDraft() : true
  }, [locked, stateDirty, states, edits, commands, setStateEdit, draftUnsaved, saveDraft])

  if (lostRead(definition)) return <div className="page-scroll"><QueryError query={definition} /></div>
  if (!def || !body || !saved) return <div className="page-scroll"><p className="hint">{t('loading')}</p></div>

  const name = (id: string | null) => (id === null ? t('wfe.from.any') : (states.find((s) => s.id === id)?.name ?? '?'))
  const current = selected !== null ? body.transitions[selected] : undefined
  const chosenState = stateId !== null ? states.find((item) => item.id === stateId) : undefined
  const knownStates = new Set(states.map((item) => item.id))
  const dangling = body.transitions.filter((item) => (item.fromStatusId !== null && !knownStates.has(item.fromStatusId)) || !knownStates.has(item.toStatusId)).length
  // One step at a time on a narrow screen: the list, or what was chosen in it.
  const showMain = !(stacked && ((tab === 'states' && chosenState) || (tab === 'transitions' && view === 'list' && current)))
  const draftTab = tab !== 'states'
  const title = manage ? t('wfe.title') : t('wfe.title.readOnly')
  return (
    <div className="wfe">
      <UnsavedBlocker active={unsaved} onSave={saveEverything} copy={LEAVE_COPY} />
      <header className="wfe-head">
        <Link className="btn btn-ghost" to={back} state={backState}>← {t('wfe.back')}</Link>
        <h2>{title}</h2>
        {draftTab ? (
          <span className="wfe-status" role="status">
            {draftNote === 'saved' ? t('wfe.draft.saved') : draftNote === 'failed' ? t('wfe.draft.failed') : draftNote === 'lost' ? t('lost.save') : draftUnsaved ? t('wfe.dirty') : changed ? '' : t('wfe.clean')}
          </span>
        ) : null}
        {manage && draftTab ? (
          <div className="wfe-actions">
            <Button variant="ghost" onClick={() => void discard()} disabled={!changed && !draftUnsaved}>{t('wfe.draft.discard')}</Button>
            <Button variant="secondary" onClick={() => void saveDraft()} disabled={!draftUnsaved || savingDraft}>{savingDraft ? t('wfe.draft.saving') : t('wfe.draft.save')}</Button>
            <Button onClick={() => void open()} disabled={!changed}>{t('wfe.review')}</Button>
          </div>
        ) : null}
      </header>
      {locked ? <p className="form-error wfe-note" role="alert">{t('wfe.locked')}</p> : null}
      {!manage && !locked ? <p className="hint wfe-note">{archived ? t('wfe.readOnly.archived') : t('wfe.readOnly')}</p> : null}
      {restored && draftTab ? <p className="hint wfe-note" role="status">{t('wfe.draft.restored')}</p> : null}
      {dangling > 0 ? (
        <p className="wfe-note wfe-dangling" role="alert">
          {t('wfe.draft.dangling', { count: dangling })}{' '}
          {manage ? <Button variant="secondary" onClick={() => update((c) => ({ ...c, transitions: c.transitions.filter((item) => (item.fromStatusId === null || knownStates.has(item.fromStatusId)) && knownStates.has(item.toStatusId)) }))}>{t('wfe.draft.dangling.remove', { count: dangling })}</Button> : null}
        </p>
      ) : null}
      <div role="tablist" className="wfe-tabs" aria-label={t('wfe.tabs')}>
        {(['states', 'transitions', 'settings'] as const).map((id) => (
          <button key={id} type="button" role="tab" id={`wfe-tab-${id}`} aria-selected={tab === id} aria-controls={`wfe-panel-${id}`} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{t(`wfe.tab.${id}`)}</button>
        ))}
      </div>
      <div className="wfe-body cq" role="tabpanel" id={`wfe-panel-${tab}`} aria-labelledby={`wfe-tab-${tab}`}>
        {showMain ? (
          <div className="wfe-main">
            {tab === 'states' ? (
              <StatesList states={states} counts={counts} selectedId={stateId} edits={edits} manage={manage} commands={commands} onSelect={(id) => { setStateId(id); setFocusName(false) }} />
            ) : null}
            {tab === 'transitions' ? (
              <>
                <div className="wfe-view" role="group" aria-label={t('wfe.view.label')}>
                  <button type="button" aria-pressed={view === 'list' || phone} onClick={() => setView('list')}>{t('wfe.view.list')}</button>
                  {phone ? null : <button type="button" aria-pressed={view === 'graph'} onClick={() => setView('graph')}>{t('wfe.view.graph')}</button>}
                </div>
                {phone ? <p className="hint" role="note">{t('wfe.view.phone')}</p> : null}
                {view === 'list' || phone ? (
                  <TransitionList
                    body={body}
                    states={states}
                    manage={manage}
                    selected={selected}
                    nameOf={name}
                    mode={body.mode}
                    onSelect={setSelected}
                    onAdd={() => {
                      update((current) => ({ ...current, transitions: [...current.transitions, newTransition(states, current.transitions.map((x) => x.name), t('wfe.add'))] }))
                      setSelected(body.transitions.length)
                    }}
                  />
                ) : (
                  <div className="wfe-graph-wrap"><Graph body={body} states={states} selected={selected} onSelect={(i) => { setSelected(i); setView('list') }} /></div>
                )}
              </>
            ) : null}
            {tab === 'settings' ? (
              <Settings
                mode={body.mode}
                stored={def.mode}
                manage={manage}
                onMode={(mode) => update((c) => ({ ...c, mode }))}
              />
            ) : null}
          </div>
        ) : null}
        {tab === 'states' && chosenState ? (
          <StatePanel
            key={chosenState.id}
            projectId={projectId}
            workspaceId={workspaceId}
            state={chosenState}
            states={states}
            count={counts.get(chosenState.id) ?? 0}
            edit={edits[chosenState.id]}
            manage={manage}
            commands={commands}
            def={def}
            draft={body}
            focusName={focusName}
            onEdit={setStateEdit}
            onClose={() => { setStateId(null); setFocusName(false) }}
            onRemoved={(id) => { setStateEdit(id, undefined); setStateId(null) }}
            onMove={(step) => {
              const at = states.findIndex((item) => item.id === chosenState.id)
              const other = states[at + step]
              if (other) void commands.swap(chosenState, other, step)
            }}
          />
        ) : null}
        {tab === 'transitions' && view === 'list' && current && selected !== null ? (
          <TransitionEditor
            key={selected}
            transition={current}
            index={selected}
            states={states}
            manage={manage}
            projectId={projectId}
            issues={review?.report?.errors ?? []}
            onChange={(patch) => setTransition(selected, patch)}
            onDelete={() => {
              update((c) => ({ ...c, transitions: c.transitions.filter((_, i) => i !== selected) }))
              setSelected(null)
            }}
            onClose={() => setSelected(null)}
          />
        ) : null}
      </div>
      {review ? (
        <ReviewDialog
          review={review}
          body={body}
          states={states}
          onChange={setReview}
          onApply={() => void apply()}
          onClose={() => setReview(null)}
          onAddExits={(ends) => {
            // The ways out go into the draft, and the check runs again on it: the person sees what was added before applying.
            const next = { ...body, transitions: [...body.transitions, ...exitTransitions(ends, states, body.transitions.map((x) => x.name))] }
            setBody(next)
            setDraftNote(null)
            void open(next)
          }}
        />
      ) : null}
      {conflict ? <ConflictDialog latest={conflict} onKeep={() => void adopt(conflict, true)} onReload={() => void adopt(conflict, false)} /> : null}
    </div>
  )
}

// ---- Transition list and editor ----------------------------------------------------------------

function TransitionList({ body, states, manage, selected, nameOf, mode, onSelect, onAdd }: { body: WorkflowDraftBody; states: WorkflowState[]; manage: boolean; selected: number | null; nameOf: (id: string | null) => string; mode: 'FLEXIBLE' | 'CONTROLLED'; onSelect: (index: number | null) => void; onAdd: () => void }) {
  const { t } = useI18n()
  return (
    <section className="wfe-list">
      {manage ? <Button variant="secondary" onClick={onAdd} disabled={states.length < 2}>{t('wfe.add')}</Button> : null}
      {states.length < 2 ? <p className="hint">{t('wfe.noStates')}</p> : null}
      {body.transitions.length === 0 ? (
        <p className="hint">{mode === 'FLEXIBLE' ? t('wfe.empty.flexible') : t('wfe.empty')}</p>
      ) : (
        <ul className="wfe-rows">
          {body.transitions.map((transition, index) => {
            const counts = ruleCounts(transition.rules)
            return (
              <li key={transition.id ?? `new-${String(index)}`}>
                <button type="button" className={selected === index ? 'wfe-row active' : 'wfe-row'} aria-pressed={selected === index} aria-label={t('wfe.edit', { name: transition.name })} onClick={() => onSelect(selected === index ? null : index)}>
                  <span className="wfe-row-name">{transition.name}</span>
                  <span className="wfe-row-path">{nameOf(transition.fromStatusId)} → {nameOf(transition.toStatusId)}</span>
                  <span className="wfe-row-rules">{[counts.restrict, counts.input, counts.validate].join(' · ')}</span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function toggleKind(rules: WorkflowRule[], kind: (typeof RESTRICT_KINDS)[number], on: boolean): WorkflowRule[] {
  const rest = inGroup(rules, 'restrict').filter((rule) => rule.kind !== kind)
  if (!on) return withGroup(rules, 'restrict', rest)
  const rule: WorkflowRule = kind === 'ROLE' ? { kind, atLeast: 'EDITOR' } : kind === 'USERS' ? { kind, userIds: [] } : ({ kind } as WorkflowRule)
  return withGroup(rules, 'restrict', [...rest, rule])
}

function TransitionEditor({ transition, index, states, manage, projectId, issues, onChange, onDelete, onClose }: { transition: WorkflowDraftTransition; index: number; states: WorkflowState[]; manage: boolean; projectId: string; issues: WorkflowValidation['errors']; onChange: (patch: Partial<WorkflowDraftTransition>) => void; onDelete: () => void; onClose: () => void }) {
  const { t } = useI18n()
  const members = useQuery({ ...queries.projectMembers(projectId), enabled: manage })
  const types = useQuery({ ...queries.projectTypes(projectId), enabled: manage })
  const ordered = [...states].sort((a, b) => a.position - b.position)
  const rules = transition.rules
  const restrict = inGroup(rules, 'restrict')
  const input = inGroup(rules, 'input').find((rule) => rule.kind === 'INPUT')
  const validate = inGroup(rules, 'validate')
  const has = (kind: string) => restrict.some((rule) => rule.kind === kind)
  const role = restrict.find((rule) => rule.kind === 'ROLE')
  const users = restrict.find((rule) => rule.kind === 'USERS')
  const setInput = (next: { fields: string[]; reason: boolean; comment: boolean }) =>
    onChange({ rules: withGroup(rules, 'input', next.fields.length === 0 && !next.reason && !next.comment ? [] : [{ kind: 'INPUT', fields: next.fields, ...(next.reason ? { reason: true } : {}), ...(next.comment ? { comment: true } : {}) }]) })
  const inputNow = input?.kind === 'INPUT' ? { fields: input.fields, reason: input.reason === true, comment: input.comment === true } : { fields: [], reason: false, comment: false }
  const setValidate = (next: WorkflowRule[]) => onChange({ rules: withGroup(rules, 'validate', next) })
  const has2 = (kind: string) => validate.some((rule) => rule.kind === kind)
  const flag = (kind: 'CHILDREN_FINISHED' | 'NO_OPEN_BLOCKERS', on: boolean) => setValidate(on ? [...validate, { kind }] : validate.filter((rule) => rule.kind !== kind))
  const mine = issuesFor(issues, index)
  const off = !manage
  return (
    // Beside the list (a container of 56rem or more) the person sets the panel's width (PFI-089); narrower, it sits below.
    <ResizablePanel className="wfe-editor" ariaLabel={t('wfe.editor.title')} label={t('wfe.editor.resize')} resetLabel={t('layout.resetWidth')} name="workflowEditor" min={WFE_EDITOR_MIN} max={WFE_EDITOR_MAX} fallback={WFE_EDITOR_DEFAULT} room={wfeEditorRoom}>
      <div className="wfe-editor-head">
        <h3>{t('wfe.editor.title')}</h3>
        <Button variant="ghost" onClick={onClose}>{t('wfe.editor.close')}</Button>
      </div>
      {mine.length > 0 ? (
        <ul className="wfe-issues" role="alert">
          {mine.map((issue, i) => <li key={i}>{issueText(issue.code, t)}</li>)}
        </ul>
      ) : null}
      <Field label={t('wfe.name')} limit={{ value: transition.name, max: SHORT_NAME_MAX }}><input value={transition.name} disabled={off} onChange={(event) => onChange({ name: event.target.value })} /></Field>
      <div className="wfe-pair">
        <label className="field"><span>{t('wfe.from')}</span>
          <select value={transition.fromStatusId ?? ''} disabled={off} onChange={(event) => onChange({ fromStatusId: event.target.value || null })}>
            <option value="">{t('wfe.from.any')}</option>
            {ordered.map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
          </select>
        </label>
        <label className="field"><span>{t('wfe.to')}</span>
          <select value={transition.toStatusId} disabled={off} onChange={(event) => onChange({ toStatusId: event.target.value })}>
            {ordered.map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
          </select>
        </label>
      </div>
      <fieldset disabled={off}>
        <legend>{t('wfe.filters.hierarchy')}</legend>
        <label className="wfe-check"><input type="checkbox" checked={transition.hierarchyKinds === null} onChange={(event) => onChange({ hierarchyKinds: event.target.checked ? null : [...HIERARCHY_KINDS] })} /> {t('wfe.filters.all')}</label>
        {transition.hierarchyKinds !== null
          ? HIERARCHY_KINDS.map((kind) => (
              <label key={kind} className="wfe-check"><input type="checkbox" checked={transition.hierarchyKinds?.includes(kind) === true} onChange={(event) => { const set = new Set(transition.hierarchyKinds ?? []); if (event.target.checked) set.add(kind); else set.delete(kind); onChange({ hierarchyKinds: [...set] }) }} /> {t(`wfe.hierarchy.${kind}`)}</label>
            ))
          : null}
      </fieldset>
      <fieldset disabled={off}>
        <legend>{t('wfe.filters.type')}</legend>
        {/* Unchecking All selects every type, so it waits for the list: before it arrives it would select none. */}
        <label className="wfe-check"><input type="checkbox" checked={transition.typeIds === null} disabled={transition.typeIds === null && !types.data} onChange={(event) => onChange({ typeIds: event.target.checked ? null : (types.data ?? []).map((type) => type.id) })} /> {t('wfe.filters.all')}</label>
        {transition.typeIds !== null ? (
          <div className="fluid-grid wfe-checks">
            {(types.data ?? []).map((type) => (
              <label key={type.id} className="wfe-check"><input type="checkbox" checked={transition.typeIds?.includes(type.id) === true} onChange={(event) => { const set = new Set(transition.typeIds ?? []); if (event.target.checked) set.add(type.id); else set.delete(type.id); onChange({ typeIds: [...set] }) }} /> {type.name}</label>
            ))}
          </div>
        ) : null}
      </fieldset>
      <fieldset disabled={off}>
        <legend>{t('wfe.restrict.title')}</legend>
        <p className="hint">{t('wfe.restrict.hint')}</p>
        <div className="fluid-grid wfe-checks">
        <label className="wfe-check"><input type="checkbox" checked={has('ROLE')} onChange={(event) => onChange({ rules: toggleKind(rules, 'ROLE', event.target.checked) })} /> {t('wfe.restrict.ROLE')}</label>
        {role?.kind === 'ROLE' ? (
          <select aria-label={t('wfe.restrict.ROLE')} value={role.atLeast} disabled={off} onChange={(event) => onChange({ rules: withGroup(rules, 'restrict', restrict.map((rule) => (rule.kind === 'ROLE' ? { kind: 'ROLE', atLeast: event.target.value as 'EDITOR' | 'ADMIN' } : rule))) })}>
            <option value="EDITOR">{t('wfe.restrict.ROLE.EDITOR')}</option>
            <option value="ADMIN">{t('wfe.restrict.ROLE.ADMIN')}</option>
          </select>
        ) : null}
        {(['ASSIGNEE', 'CREATOR', 'REQUESTER'] as const).map((kind) => (
          <label key={kind} className="wfe-check"><input type="checkbox" checked={has(kind)} onChange={(event) => onChange({ rules: toggleKind(rules, kind, event.target.checked) })} /> {t(`wfe.restrict.${kind}`)}</label>
        ))}
        <label className="wfe-check"><input type="checkbox" checked={has('USERS')} onChange={(event) => onChange({ rules: toggleKind(rules, 'USERS', event.target.checked) })} /> {t('wfe.restrict.USERS')}</label>
        </div>
        {users?.kind === 'USERS' ? (
          <div className="wfe-users">
            {(members.data ?? []).map((member) => (
              <label key={member.userId} className="wfe-check"><input type="checkbox" checked={users.userIds.includes(member.userId)} onChange={(event) => onChange({ rules: withGroup(rules, 'restrict', restrict.map((rule) => (rule.kind === 'USERS' ? { kind: 'USERS', userIds: event.target.checked ? [...rule.userIds, member.userId] : rule.userIds.filter((id) => id !== member.userId) } : rule))) })} /> {member.displayName}</label>
            ))}
          </div>
        ) : null}
      </fieldset>
      <fieldset disabled={off}>
        <legend>{t('wfe.input.title')}</legend>
        <p className="hint">{t('wfe.input.hint')}</p>
        <div className="fluid-grid wfe-checks">
        {INPUT_FIELDS.map((field) => (
          <label key={field} className="wfe-check"><input type="checkbox" checked={inputNow.fields.includes(field)} onChange={(event) => setInput({ ...inputNow, fields: event.target.checked ? [...inputNow.fields, field] : inputNow.fields.filter((f) => f !== field) })} /> {t(`transition.field.${field}`)}</label>
        ))}
        <label className="wfe-check"><input type="checkbox" checked={inputNow.reason} onChange={(event) => setInput({ ...inputNow, reason: event.target.checked })} /> {t('wfe.input.reason')}</label>
        <label className="wfe-check"><input type="checkbox" checked={inputNow.comment} onChange={(event) => setInput({ ...inputNow, comment: event.target.checked })} /> {t('wfe.input.comment')}</label>
        </div>
      </fieldset>
      <fieldset disabled={off}>
        <legend>{t('wfe.validate.title')}</legend>
        <label className="wfe-check"><input type="checkbox" checked={has2('CHILDREN_FINISHED')} onChange={(event) => flag('CHILDREN_FINISHED', event.target.checked)} /> {t('wfe.validate.CHILDREN_FINISHED')}</label>
        <label className="wfe-check"><input type="checkbox" checked={has2('NO_OPEN_BLOCKERS')} onChange={(event) => flag('NO_OPEN_BLOCKERS', event.target.checked)} /> {t('wfe.validate.NO_OPEN_BLOCKERS')}</label>
        {validate.map((rule, i) =>
          rule.kind === 'WAS_IN_STATE' ? (
            <div key={i} className="wfe-cond">
              <select aria-label={t('wfe.validate.wasIn.add')} value={rule.negate === true ? 'never' : 'was'} onChange={(event) => setValidate(validate.map((r, j) => (j === i ? { ...rule, negate: event.target.value === 'never' } : r)))}>
                <option value="was">{t('wfe.validate.wasIn.was')}</option>
                <option value="never">{t('wfe.validate.wasIn.never')}</option>
              </select>
              <select aria-label={t('wfe.from')} value={rule.statusId} onChange={(event) => setValidate(validate.map((r, j) => (j === i ? { ...rule, statusId: event.target.value } : r)))}>
                {ordered.map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
              </select>
              <Button variant="ghost" aria-label={t('wfe.validate.remove')} onClick={() => setValidate(validate.filter((_, j) => j !== i))}>×</Button>
            </div>
          ) : rule.kind === 'FIELD' ? (
            <FieldRuleRow key={i} rule={rule} projectId={projectId} members={members.data ?? []} onChange={(next) => setValidate(validate.map((r, j) => (j === i ? next : r)))} onRemove={() => setValidate(validate.filter((_, j) => j !== i))} />
          ) : null,
        )}
        <div className="wfe-adds">
          <Button variant="ghost" onClick={() => setValidate([...validate, { kind: 'WAS_IN_STATE', statusId: ordered[0]?.id ?? '', negate: false }])}>{t('wfe.validate.wasIn.add')}</Button>
          <Button variant="ghost" onClick={() => setValidate([...validate, { kind: 'FIELD', field: 'assignee', op: 'NOT_EMPTY' }])}>{t('wfe.validate.field.add')}</Button>
        </div>
      </fieldset>
      <p className="hint">{t('wfe.action.note')}</p>
      {manage ? <Button variant="danger" onClick={onDelete}>{t('wfe.delete')}</Button> : null}
    </ResizablePanel>
  )
}

type FieldRule = Extract<WorkflowRule, { kind: 'FIELD' }>

/** One field condition: the field, an operator that field allows, and a value of the right kind. */
function FieldRuleRow({ rule, projectId, members, onChange, onRemove }: { rule: FieldRule; projectId: string; members: Array<{ userId: string; displayName: string }>; onChange: (next: WorkflowRule) => void; onRemove: () => void }) {
  const { t } = useI18n()
  const labels = useQuery({ ...queries.projectLabels(projectId), enabled: rule.field === 'labels' })
  const types = useQuery({ ...queries.projectTypes(projectId), enabled: rule.field === 'type' })
  const choices: Array<{ value: string; label: string }> =
    rule.field === 'assignee' ? members.map((m) => ({ value: m.userId, label: m.displayName }))
    : rule.field === 'priority' ? PRIORITY_VALUES.map((p) => ({ value: p, label: t(`work.priority.${p}`) }))
    : rule.field === 'type' ? (types.data ?? []).map((type) => ({ value: type.id, label: type.name }))
    : rule.field === 'labels' ? (labels.data ?? []).map((label) => ({ value: label.id, label: label.name }))
    : []
  const first = choices[0]?.value ?? null
  const many = rule.op === 'IN'
  const list = Array.isArray(rule.value) ? (rule.value as string[]) : []
  const set = (value: unknown) => onChange({ ...rule, value })
  return (
    <div className="wfe-cond">
      <select aria-label={t('wfe.validate.field.add')} value={rule.field} onChange={(event) => onChange(fieldRule(event.target.value, 'NOT_EMPTY', null))}>
        {FIELD_RULE_FIELDS.map((field) => <option key={field} value={field}>{field === 'estimate' ? t('wfe.field.estimate') : t(`transition.field.${field}`)}</option>)}
      </select>
      <select aria-label={t('wfe.validate.op')} value={rule.op} onChange={(event) => onChange(fieldRule(rule.field, event.target.value, first))}>
        {opsFor(rule.field).map((op) => <option key={op} value={op}>{t(`wfe.validate.op.${op as 'EQ'}`)}</option>)}
      </select>
      {isValueless(rule.op) ? null : rule.field === 'dueOn' ? (
        <input type="date" aria-label={t('transition.field.dueOn')} value={String(rule.value ?? '')} onChange={(event) => set(event.target.value)} />
      ) : many ? (
        <span className="wfe-values" role="group" aria-label={t('wfe.validate.values')}>
          {choices.map((choice) => (
            <label key={choice.value} className="wfe-check"><input type="checkbox" checked={list.includes(choice.value)} onChange={(event) => set(event.target.checked ? [...list, choice.value] : list.filter((v) => v !== choice.value))} /> {choice.label}</label>
          ))}
        </span>
      ) : (
        <select aria-label={t('wfe.validate.value')} value={String(rule.value ?? '')} onChange={(event) => set(event.target.value)}>
          {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      )}
      <Button variant="ghost" aria-label={t('wfe.validate.remove')} onClick={onRemove}>×</Button>
    </div>
  )
}

/** The server refuses a change of the workflow because the person lost the right to it, or the Project was archived meanwhile. */
const editingEnded = (code: string | undefined): boolean => code === 'forbidden' || code === 'project_archived'

function issueText(code: string, t: ReturnType<typeof useI18n>['t']): string {
  const key = `wfe.error.${code}` as MessageKey
  const known = ['same_state', 'duplicate_name', 'invalid_name', 'unknown_state', 'unknown_transition', 'unknown_user', 'unknown_type', 'empty_input']
  return known.includes(code) ? t(key) : t('wfe.error.generic', { code })
}

// ---- Graph and settings ------------------------------------------------------------------------

function Graph({ body, states, selected, onSelect }: { body: WorkflowDraftBody; states: WorkflowState[]; selected: number | null; onSelect: (index: number) => void }) {
  const { t } = useI18n()
  // The text is rem, so the boxes, the spaces between them and the label places grow with the text size (PFI-146).
  const S = useChartScale()
  const { nodes, width, height } = layoutStates(states, 4, { w: 240 * S, h: 112 * S })
  const at = new Map(nodes.map((node) => [node.id, node]))
  const W = 150 * S
  const H = 44 * S
  const center = (id: string) => {
    const node = at.get(id)
    return node ? { x: node.x + W / 2, y: node.y + H / 2 } : null
  }
  // The line stops at the edge of the box it points to, so its arrow head is not drawn under that box.
  const edge = (from: { x: number; y: number }, to: { x: number; y: number }, pad: number) => {
    const dx = to.x - from.x
    const dy = to.y - from.y
    const scale = Math.min(dx === 0 ? Infinity : (W / 2 + pad) / Math.abs(dx), dy === 0 ? Infinity : (H / 2 + pad) / Math.abs(dy), 1)
    return { x: to.x - dx * scale, y: to.y - dy * scale }
  }
  const geometry = (transition: WorkflowDraftTransition) => {
    const target = center(transition.toStatusId)
    if (!target) return null
    const source = transition.fromStatusId ? center(transition.fromStatusId) : { x: target.x - W / 2 - 36 * S, y: target.y - H / 2 - 28 * S }
    if (!source) return null
    return { end: edge(source, target, 3 * S), start: transition.fromStatusId ? edge(target, source, 0) : source }
  }
  // Edges between the same two boxes get their labels on separate lines.
  const seen = new Map<string, number>()
  return (
    <svg className="wfe-graph" role="img" aria-label={t('wfe.graph.label')} viewBox={`0 0 ${String(width)} ${String(height)}`} width="100%" style={{ minWidth: `max(40rem, ${String(width)}px)` }}>
      <defs>
        <marker id="wfe-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0L10 5L0 10z" fill="currentColor" /></marker>
      </defs>
      {body.transitions.map((transition, index) => {
        const line = geometry(transition)
        if (!line) return null
        const { start, end } = line
        const label = transition.fromStatusId ? transition.name : `${t('wfe.graph.any')}: ${transition.name}`
        return (
          <g key={transition.id ?? `n-${String(index)}`} className={selected === index ? 'wfe-edge active' : 'wfe-edge'} onClick={() => onSelect(index)}>
            <title>{label}</title>
            <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} strokeDasharray={transition.fromStatusId ? undefined : '4 3'} markerEnd="url(#wfe-arrow)" stroke="currentColor" strokeWidth={selected === index ? 2.5 : 1.5} />
            <line x1={start.x} y1={start.y} x2={end.x} y2={end.y} stroke="transparent" strokeWidth={12 * S} />
          </g>
        )
      })}
      {nodes.map((node) => {
        const state = states.find((s) => s.id === node.id)
        return (
          <g key={node.id} transform={`translate(${String(node.x)} ${String(node.y)})`}>
            <rect width={W} height={H} rx={8 * S} className={`wfe-node category-${(state?.category ?? 'IN_PROGRESS').toLowerCase()}`} />
            <text x={W / 2} y={H / 2 + 5 * S} textAnchor="middle">{state?.name}</text>
          </g>
        )
      })}
      {body.transitions.map((transition, index) => {
        const line = geometry(transition)
        if (!line) return null
        const key = `${transition.fromStatusId ?? '*'}>${transition.toStatusId}`
        const nth = seen.get(key) ?? 0
        seen.set(key, nth + 1)
        return <text key={`l-${transition.id ?? String(index)}`} className="wfe-edge-label" x={(line.start.x + line.end.x) / 2} y={(line.start.y + line.end.y) / 2 - (6 + nth * 13) * S} textAnchor="middle">{transition.name}</text>
      })}
    </svg>
  )
}

function Settings({ mode, stored, manage, onMode }: { mode: 'FLEXIBLE' | 'CONTROLLED'; stored: 'FLEXIBLE' | 'CONTROLLED'; manage: boolean; onMode: (mode: 'FLEXIBLE' | 'CONTROLLED') => void }) {
  const { t } = useI18n()
  return (
    <section className="wfe-settings">
      <fieldset disabled={!manage}>
        <legend>{t('wfe.mode.label')}</legend>
        {(['FLEXIBLE', 'CONTROLLED'] as const).map((value) => (
          <label key={value} className="wfe-mode">
            <input type="radio" name="wfe-mode" checked={mode === value} onChange={() => onMode(value)} />
            <span><strong>{t(`wfe.mode.${value}`)}</strong><small className="hint">{t(`wfe.mode.${value}.hint`)}</small></span>
          </label>
        ))}
      </fieldset>
      {mode !== stored ? (
        <p className="hint wfe-mode-change" role="status">
          {t(mode === 'CONTROLLED' ? 'wfe.mode.change.CONTROLLED' : 'wfe.mode.change.FLEXIBLE')}
        </p>
      ) : null}
      <section aria-labelledby="wfe-system">
        <h3 id="wfe-system">{t('wfe.system.title')}</h3>
        <ul>
          <li>{t('wfe.system.subtasks')}</li>
          <li>{t('wfe.system.archived')}</li>
          <li>{t('wfe.system.blockers')}</li>
        </ul>
      </section>
    </section>
  )
}

// ---- Review (validate and apply) and conflict --------------------------------------------------

type Review = { state: 'checking' | 'ready'; report: WorkflowValidation | null; acknowledged: Set<string>; applying: boolean; failed: boolean | 'lost' }

function ReviewDialog({ review, body, states, onChange, onApply, onClose, onAddExits }: { review: Review; body: WorkflowDraftBody; states: WorkflowState[]; onChange: (next: Review) => void; onApply: () => void; onClose: () => void; onAddExits: (ends: WorkflowState[]) => void }) {
  const { t } = useI18n()
  const report = review.report
  // Strict mode (M43, X2-10): every open State a ticket can reach or holds with no way out is named, and applying needs a
  // confirmation of that list. Final States without a way out are named apart: they may be ends on purpose, so the
  // person keeps them as ends or adds a way back; only when they hold tickets (the server warns then) is an answer needed.
  const tickets = (id: string) => report?.impact.states.find((state) => state.id === id)?.tickets ?? 0
  const { stuck: ends, finals } = report ? deadEnds(body, states, tickets) : { stuck: [], finals: [] }
  const endsKey = ends.map((state) => state.id).join()
  const finalsKey = finals.map((state) => state.id).join()
  const [confirmedEnds, setConfirmedEnds] = useState<string | null>(null)
  const [keptFinals, setKeptFinals] = useState<string | null>(null)
  // A new check starts with nothing acknowledged: the confirmations go with it.
  useEffect(() => { setConfirmedEnds(null); setKeptFinals(null) }, [report])
  const endsConfirmed = ends.length === 0 || confirmedEnds === endsKey
  const finalsAnswered = !finals.some((state) => tickets(state.id) > 0) || keptFinals === finalsKey
  // The server's own warning about the same States is answered by these two.
  const covered = (code: string) => code === 'states_without_exit' && (ends.length > 0 || finals.length > 0)
  const answer = (confirmed: string | null, kept: string | null) => {
    setConfirmedEnds(confirmed)
    setKeptFinals(kept)
    const next = new Set(review.acknowledged)
    const done = (ends.length === 0 || confirmed === endsKey) && (!finals.some((state) => tickets(state.id) > 0) || kept === finalsKey)
    if (done && report?.warnings.some((warning) => warning.code === 'states_without_exit')) next.add('states_without_exit')
    else next.delete('states_without_exit')
    onChange({ ...review, acknowledged: next })
  }
  const unacknowledged = report?.warnings.filter((warning) => !covered(warning.code) && !review.acknowledged.has(warning.code)) ?? []
  const ready = report !== null && report.valid && unacknowledged.length === 0 && endsConfirmed && finalsAnswered && !review.applying
  const why = (state: WorkflowState) => [state.isInitial ? t('wfe.review.ends.start') : null, tickets(state.id) > 0 ? t('wfe.review.ends.tickets', { count: tickets(state.id) }) : null].filter(Boolean).join(' · ') || t('wfe.review.ends.reached')
  return (
    <Dialog open title={t('wfe.review.title')} onClose={() => { if (!review.applying) onClose() }} size="md">
      {review.state === 'checking' ? <p className="hint" role="status">{t('wfe.review.checking')}</p> : null}
      {report ? (
        <div className="wfe-review">
          <p>{t('wfe.review.impact', { added: report.impact.added, removed: report.impact.removed, changed: report.impact.changed })}</p>
          {report.errors.length > 0 ? (
            <section aria-label={t('wfe.review.errors')}>
              <h3>{t('wfe.review.errors')}</h3>
              <ul className="wfe-issues">
                {report.errors.map((issue, i) => (
                  <li key={i}>{issue.transitionIndex !== null ? `${body.transitions[issue.transitionIndex]?.name ?? t('wfe.issue.at', { index: String(issue.transitionIndex + 1) })}: ` : ''}{issueText(issue.code, t)}</li>
                ))}
              </ul>
            </section>
          ) : null}
          {ends.length > 0 ? (
            <section aria-label={t('wfe.review.ends')} className="wfe-warning">
              <h3>{t('wfe.review.ends')}</h3>
              <p>{t('wfe.review.ends.body')}</p>
              <ul>
                {ends.map((state) => (
                  <li key={state.id}><strong>{state.name}</strong> — {why(state)}</li>
                ))}
              </ul>
              <div className="dialog-actions">
                <Button variant="secondary" onClick={() => onAddExits(ends)} disabled={review.applying}>{t('wfe.review.ends.add')}</Button>
              </div>
              <label className="wfe-check"><input type="checkbox" checked={confirmedEnds === endsKey} disabled={review.applying} onChange={(event) => answer(event.target.checked ? endsKey : null, keptFinals)} /> {t('wfe.review.ends.confirm')}</label>
            </section>
          ) : null}
          {finals.length > 0 ? (
            <section aria-label={t('wfe.review.finals')} className="wfe-finals">
              <h3>{t('wfe.review.finals')}</h3>
              <p>{t('wfe.review.finals.body')}</p>
              <ul>
                {finals.map((state) => (
                  <li key={state.id}><strong>{state.name}</strong> — {why(state)}</li>
                ))}
              </ul>
              <div className="dialog-actions">
                <Button variant="secondary" onClick={() => onAddExits(finals)} disabled={review.applying}>{t('wfe.review.finals.add')}</Button>
              </div>
              {finals.some((state) => tickets(state.id) > 0) ? (
                <label className="wfe-check"><input type="checkbox" checked={keptFinals === finalsKey} disabled={review.applying} onChange={(event) => answer(confirmedEnds, event.target.checked ? finalsKey : null)} /> {t('wfe.review.finals.keep')}</label>
              ) : null}
            </section>
          ) : null}
          {report.warnings.some((warning) => !covered(warning.code)) ? (
            <section aria-label={t('wfe.review.warnings')}>
              <h3>{t('wfe.review.warnings')}</h3>
              {report.warnings.filter((warning) => !covered(warning.code)).map((warning) => {
                const names = namesIn(warning.details)
                return (
                  <div key={warning.code} className="wfe-warning">
                    <p>{names ? `${t(`wfe.warning.${warning.code}` as MessageKey).replace(/[.。]$/, '')}: ${names}` : t(`wfe.warning.${warning.code}` as MessageKey)}</p>
                    <label className="wfe-check"><input type="checkbox" checked={review.acknowledged.has(warning.code)} disabled={review.applying} onChange={(event) => { const next = new Set(review.acknowledged); if (event.target.checked) next.add(warning.code); else next.delete(warning.code); onChange({ ...review, acknowledged: next }) }} /> {t('wfe.review.ack')}</label>
                  </div>
                )
              })}
            </section>
          ) : null}
          {report.valid && report.warnings.length === 0 && ends.length === 0 ? <p className="hint">{t('wfe.review.ok')}</p> : null}
          <section aria-label={t('wfe.review.states')}>
            <h3>{t('wfe.review.states')}</h3>
            <ul>
              {report.impact.states.map((state) => <li key={state.id}><strong>{state.name}</strong> — {t('wfe.review.paths', { tickets: state.tickets, before: state.pathsOutBefore, after: state.pathsOutAfter })}</li>)}
            </ul>
          </section>
        </div>
      ) : null}
      <div className="dialog-actions">
        {review.failed ? <p className="form-error" role="alert">{t(review.failed === 'lost' ? 'lost.done' : 'wfe.apply.failed')}</p> : null}
        <Button variant="secondary" onClick={onClose} disabled={review.applying}>{t('wfe.review.close')}</Button>
        <Button onClick={onApply} disabled={!ready}>{review.applying ? t('wfe.review.applying') : t('wfe.review.apply')}</Button>
      </div>
    </Dialog>
  )
}

function namesIn(details: Record<string, unknown>): string {
  const list = (details.states ?? details.transitions ?? details.rules) as Array<{ name?: string }> | undefined
  return Array.isArray(list) ? list.map((item) => item.name).filter(Boolean).join(', ') : ''
}

function ConflictDialog({ latest, onKeep, onReload }: { latest: WorkflowDefinition; onKeep: () => void; onReload: () => void }) {
  const { t } = useI18n()
  // M63: dropping my edits is said by the button and asked once more, with what is lost.
  const [asking, setAsking] = useState(false)
  const askRow = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (asking) askRow.current?.querySelector<HTMLButtonElement>('.btn-danger')?.focus()
  }, [asking])
  return (
    <Dialog open title={t('wfe.conflict.title')} onClose={onKeep} size="sm" closeWithBack={false}>
      <p>{t('wfe.conflict.body', { current: String(latest.version) })}</p>
      <p className="hint">{t('wfe.conflict.compare', { names: latest.transitions.map((item) => item.name).join(', ') || '—' })}</p>
      {asking ? (
        <div className="dialog-actions" ref={askRow}>
          <p>{t('wfe.conflict.reloadAsk')}</p>
          <Button variant="ghost" onClick={() => setAsking(false)}>{t('wfe.conflict.back')}</Button>
          <Button variant="danger" onClick={onReload}>{t('wfe.conflict.reloadConfirm')}</Button>
        </div>
      ) : (
        <div className="dialog-actions">
          <Button variant="secondary" onClick={() => setAsking(true)}>{t('wfe.conflict.reload')}</Button>
          <Button onClick={onKeep} data-autofocus>{t('wfe.conflict.keep')}</Button>
        </div>
      )}
    </Dialog>
  )
}

/** The transition panel's widths (CSS px): 20rem to 40rem, 28rem until the person drags it; the list keeps at least 28rem. */
const WFE_EDITOR_MIN = 320
const WFE_EDITOR_DEFAULT = 448
const WFE_EDITOR_MAX = 640
const wfeEditorRoom = () => window.innerWidth - 448 - 76
