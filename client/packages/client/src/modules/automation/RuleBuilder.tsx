import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import { isApiError } from '@penfii/api-client'
import type { AutomationProblem, AutomationRuleDetail, AutomationValidation } from '@penfii/contracts'
import { api } from '../../api'
import { queries } from '../../data/queries'
import { Badge, Button, Dialog, Field, Select } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { placeOf, saidProblem } from './saidByServer'
import type { MessageKey } from '../../i18n/messages'
import { UnsavedBlocker } from '../../ui/UnsavedBlocker'
import { ActionsEditor } from './ActionEditor'
import { ConditionEditor } from './ConditionEditor'
import { PreviewPanel } from './PreviewPanel'
import { RunHistory } from './RunHistory'
import { TriggerEditor } from './TriggerEditor'
import { describeRule } from './summary'
import { serverFieldError } from './serverFieldError'
import { automationKeys } from './keys'
import { suspendedNext, suspendedText } from './suspendedText'
import { browserZone, timeZones } from '../work/zonedTime'
import { isSprintEvent, emptyLeaf, missingForActivation, normalize, stepOf, variablesFor, type Branch, type Definition, usesDays } from './model'
import { focusFirstOver } from '../../ui/countedInput'
import { RULE_DESCRIPTION_MAX, RULE_NAME_MAX } from '../../ui/fieldLimits'
import { mergeUnits, useVersionedDraft, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { automationQueries } from './queries'
import { noAnswer } from '../../ui/lostAnswer'

const UNSAVED = { title: 'automation.unsaved.title', body: 'automation.unsaved.body', keep: 'automation.unsaved.keep', leave: 'automation.unsaved.leave', saveAndLeave: 'automation.unsaved.save' } as const

type Props = { workspaceId: string; ruleId: string }

/** The name, the description and the definition as one item each: nothing inside a definition is merged. */
type Edited = { name: string; description: string; definition: Definition }

const merge = mergeUnits<Edited>([
  { key: 'name', pick: (form) => form.name, put: (into, from) => ({ ...into, name: from.name }) },
  { key: 'description', pick: (form) => form.description, put: (into, from) => ({ ...into, description: from.description }) },
  { key: 'definition', pick: (form) => form.definition, put: (into, from) => ({ ...into, definition: from.definition }) },
])

function versioned(rule: AutomationRuleDetail): Versioned<Edited> {
  const draft = rule.draft as { scope?: { projectIds?: string[] } }
  return { value: { name: rule.name, description: rule.description ?? '', definition: normalize(rule.draft as Record<string, unknown>, draft.scope?.projectIds ?? []) }, version: rule.draftRevision }
}

/**
 * The Rule Builder: WHEN (trigger) / IF (conditions and branches) / THEN (actions) as steps, with a sentence that reads the rule
 * back. The active version is read-only here; edits go to the draft, and a new version is published only after validation and the
 * approver's confirmation of the scope the rule will be allowed to touch.
 */
/** What the save throws when the name or description is over its limit: the person has been taken to it, nothing is said twice. */
class OverLimit extends Error {}

export function RuleBuilder({ workspaceId, ruleId }: Props) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const location = useLocation()
  const returnTo = (location.state as { returnTo?: unknown } | null)?.returnTo
  /** Where the person came from (the list with its filters, or the run log); the rule list when it was opened directly. */
  const backTo = (location.state as { from?: string } | null)?.from ?? `/w/${workspaceId}/automation`
  /** A rule just made opens with the focus in its name, where the person goes on (not on the page's body). */
  const focusNameOnce = useRef((location.state as { focusName?: boolean } | null)?.focusName === true)
  const nameInput = useRef<HTMLInputElement>(null)
  const meta = useRef<HTMLDivElement>(null)
  const detail = useQuery(automationQueries.rule(ruleId))
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const rule = detail.data
  const projectIds = useMemo(() => (rule ? [...((rule.draft as { scope?: { projectIds?: string[] } }).scope?.projectIds ?? [])] : []), [rule])
  const latest = useMemo(() => (rule ? versioned(rule) : undefined), [rule])
  const form = useVersionedDraft<Edited>({ id: ruleId, latest: latest ? { ...latest, readAt: detail.dataUpdatedAt } : undefined, error: detail.error, merge })
  const definition = form.value?.definition ?? null
  const name = form.value?.name ?? ''
  const description = form.value?.description ?? ''
  const dirty = form.dirty
  // The sentence names what a condition stores by id. Asked only for a field the rule uses, as the pickers do.
  const uses = useMemo(() => { const text = JSON.stringify(definition ?? {}); return (field: string) => text.includes(`"field":"${field}"`) }, [definition])
  const onlyProject = projectIds.length === 1 ? projectIds[0]! : ''
  const board = useQuery({ ...queries.projectBoard(onlyProject), enabled: onlyProject !== '' && uses('status') })
  const labels = useQuery({ ...queries.projectLabels(onlyProject), enabled: onlyProject !== '' && uses('labels') })
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 && (uses('assignee') || uses('requester')) })
  const nameOf = (field: string, id: string) =>
    field === 'status' ? board.data?.states.find((state) => state.id === id)?.name
    : field === 'labels' ? labels.data?.find((label) => label.id === id)?.name
    : field === 'assignee' || field === 'requester' ? people.data?.find((person) => person.userId === id)?.displayName
    : undefined
  const [problems, setProblems] = useState<AutomationProblem[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<AutomationValidation | null>(null)
  // `?tab=history` opens the run history (the link a manual run's dialog offers).
  const [searchParams] = useSearchParams()
  const [step, setStep] = useState<'when' | 'if' | 'then' | 'settings' | 'preview' | 'history'>(() => (searchParams.get('tab') === 'history' ? 'history' : 'when'))

  useEffect(() => {
    if (definition !== null && focusNameOnce.current) { focusNameOnce.current = false; nameInput.current?.focus() }
  }, [definition])

  const refresh = (next: AutomationRuleDetail) => {
    queryClient.setQueryData(automationKeys.rule(ruleId), next)
    void queryClient.invalidateQueries({ queryKey: automationKeys.list(workspaceId) })
  }
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; description?: string }>({})
  const failure = (caught: unknown, lost: 'lost.save' | 'lost.done' | 'automation.error.generic' = 'lost.save') => {
    if (caught instanceof OverLimit) return
    const said = serverFieldError(caught)
    if (said) {
      setFieldErrors({ [said.field]: said.message })
      return
    }
    if (isApiError(caught)) {
      const details = caught.details as { problems?: AutomationProblem[] } | undefined
      if (caught.code === 'automation_invalid' && details?.problems) {
        setProblems(details.problems)
        setError(t('automation.error.invalid'))
        return
      }
      if (caught.code === 'version_conflict') return setError(t('automation.error.conflict'))
      if (caught.code === 'scope_changed') return setError(t('automation.error.scopeChanged'))
    }
    setError(t(noAnswer(caught) ? lost : 'automation.error.generic'))
  }

  const save = useMutation({
    mutationFn: async () => {
      if (!rule || !definition) throw new Error('not loaded')
      // A name or description over its limit stays as typed and nothing is sent; the person is taken to it (PFI-139, PFI-140).
      if (focusFirstOver(meta.current)) throw new OverLimit()
      // The definition and the revision go with every save (only then does the server check the revision); a name or description only when
      // the person changed it, so that one changed elsewhere (by the API or MCP, which moves no revision) is not put back.
      const sent = form.value!
      const from = form.baseValue!
      const next = await api.updateAutomationRule(ruleId, {
        ...(sent.name !== from.name ? { name: sent.name } : {}),
        ...(sent.description !== from.description ? { description: sent.description || null } : {}),
        definition: sent.definition as never,
        expectedDraftRevision: form.baseVersion,
      })
      form.saved(sent, versioned(next))
      return next
    },
    onSuccess: (next) => { setError(null); setNotice(t('automation.saved')); refresh(next) },
    onError: (caught) => {
      setNotice(null)
      if (isApiError(caught) && caught.code === 'version_conflict') {
        setError(null)
        form.conflict()
        void queryClient.invalidateQueries({ queryKey: automationKeys.rule(ruleId) })
      } else failure(caught)
    },
  })
  const validate = useMutation({
    mutationFn: () => api.validateAutomationRule(ruleId),
    onSuccess: (result) => {
      setProblems(result.problems); setError(null); setNotice(result.valid ? t('automation.validate.ok') : null)
      // A finding is listed under its own tab: pressed from another one, that tab is opened, so that something is seen.
      const first = result.problems[0]
      if (first && !result.problems.some((p) => stepOf(p.pointer) === step)) setStep(stepOf(first.pointer))
    },
    // Only a check: nothing was asked to change.
    onError: (caught) => failure(caught, 'automation.error.generic'),
  })
  const activate = useMutation({
    mutationFn: (hash: string) => api.activateAutomationRule(ruleId, hash),
    onSuccess: (next) => { setConfirm(null); setError(null); setNotice(t('automation.activated')); refresh(next) },
    onError: (caught) => { setConfirm(null); failure(caught, 'lost.done') },
  })
  const toggle = useMutation({
    mutationFn: async () => {
      if (!rule) throw new Error('not loaded')
      if (rule.state === 'ACTIVE') return api.deactivateAutomationRule(ruleId)
      const check = await api.previewAutomationReapproval(ruleId)
      return rule.state === 'SUSPENDED' ? api.reapproveAutomationRule(ruleId, check.scopeHash) : api.enableAutomationRule(ruleId, check.scopeHash)
    },
    onSuccess: (next) => { setError(null); refresh(next) },
    onError: (caught) => failure(caught, 'lost.done'),
  })

  // Saving first makes validation and activation judge what is on screen.
  const startActivation = async () => {
    setError(null)
    try {
      if (dirty) await save.mutateAsync()
      const result = await api.validateAutomationRule(ruleId)
      setProblems(result.problems)
      if (!result.valid) return setError(t('automation.error.invalid'))
      setConfirm(result)
    } catch (caught) {
      // A refused save has been said already.
      if (!(isApiError(caught) && caught.code === 'version_conflict')) failure(caught, dirty ? 'lost.save' : 'automation.error.generic')
    }
  }

  const back = <Link className="btn btn-ghost" to={backTo} state={returnTo ? { returnTo } : undefined}>{t('automation.back')}</Link>
  // Refused while open: the settings go, what the person wrote themselves stays to be copied.
  if (form.closed && detail.dataUpdatedAt > 0) {
    const lost = form.lost
    return (
      <div className="automation-closed">
        <AccessEnded
          title={t('automation.error.cannotOpen')}
          body={t('draft.closed.body')}
          texts={[
            ...(lost && lost.value.name !== lost.base.name ? [{ part: 'name' as const, text: lost.value.name }] : []),
            ...(lost && lost.value.description !== lost.base.description ? [{ part: 'description' as const, text: lost.value.description }] : []),
          ]}
        />
        {back}
      </div>
    )
  }
  // An error first: a rule that failed to load has no data, and the page said "loading" for ever (QA review). A rule the person
  // may not open (403) or that does not exist (404) is the same terminal answer, with the way back.
  if (detail.isError && (!rule || !definition)) {
    const closed = isApiError(detail.error) && (detail.error.status === 403 || detail.error.status === 404)
    return (
      <div className="automation-closed">
        <p className={closed ? 'hint' : 'form-error'} role="alert">{t(closed ? 'automation.error.cannotOpen' : 'automation.error.generic')}</p>
        {back}
      </div>
    )
  }
  if (!rule || !definition) return <p className="hint" role="status">{t('loading')}</p>

  const change = (patch: Partial<Edited>) => { form.edit((value) => ({ ...value, ...patch })); setNotice(null) }
  const edit = (next: Definition) => change({ definition: next })
  // Activation stays off until the rule says when it runs and does something (PR-20); the server checks the rest.
  const missing = missingForActivation(definition)
  const variables = variablesFor(definition.trigger, Boolean(definition.search))
  const allowChange = definition.trigger.kind === 'EVENT'
  const problemsIn = (s: typeof step) => problems.filter((p) => stepOf(p.pointer) === s)
  const setBranch = (index: number, next: Branch) => edit({ ...definition, branches: definition.branches.map((b, i) => (i === index ? next : b)) })
  const approvalLost = rule.state === 'SUSPENDED' && rule.suspendedReason === 'APPROVAL_LOST'
  const steps: Array<{ id: typeof step; label: MessageKey }> = [
    { id: 'when', label: 'automation.step.when' },
    { id: 'if', label: 'automation.step.if' },
    { id: 'then', label: 'automation.step.then' },
    { id: 'settings', label: 'automation.step.settings' },
    { id: 'preview', label: 'automation.step.preview' },
    { id: 'history', label: 'automation.step.history' },
  ]

  return (
    <div className="automation-builder page-scroll">
      <UnsavedBlocker active={dirty} copy={UNSAVED} onSave={() => save.mutateAsync().then(() => true, () => false)} />
      <header className="automation-builder-head">
        <Link className="btn btn-ghost" to={backTo} state={returnTo ? { returnTo } : undefined}>{t('automation.back')}</Link>
        {/* A project rule keeps the way back to its project (PR-20). */}
        {rule.scopeKind === 'PROJECT' && rule.projectId ? (
          <Link className="btn btn-ghost" to={`/w/${workspaceId}/projects/${rule.projectId}/settings`}>
            {t('automation.backToProject', { name: space.data?.projects.find((project) => project.id === rule.projectId)?.name ?? t('automation.backToProject.unnamed') })}
          </Link>
        ) : null}
        <h2>{rule.name}</h2>
        <Badge tone={rule.state === 'ACTIVE' ? 'accent' : 'neutral'}>{t(`automation.state.${rule.state}` as MessageKey)}</Badge>
        {rule.hasUnpublishedChanges || dirty ? <Badge tone="preview">{dirty ? t('automation.unsavedBadge') : t('automation.draftChanges')}</Badge> : null}
      </header>

      {rule.state === 'SUSPENDED' ? (
        <p className="automation-banner" role="alert">
          {suspendedText(rule, t)}{' '}
          {suspendedNext(rule, t) ? <span className="hint">{suspendedNext(rule, t)}{' '}</span> : null}
          {approvalLost || rule.suspendedReason ? <Button variant="secondary" onClick={() => toggle.mutate()} disabled={toggle.isPending}>{t('automation.reapprove')}</Button> : null}
        </p>
      ) : null}
      <div ref={meta} className="automation-meta">
        <Field label={t('automation.name')} error={fieldErrors.name} limit={{ value: name, max: RULE_NAME_MAX }}><input ref={nameInput} value={name} onChange={(event) => { change({ name: event.target.value }); setFieldErrors({}) }} /></Field>
        <div className="automation-description">
          <Field label={t('automation.description')} error={fieldErrors.description} limit={{ value: description, max: RULE_DESCRIPTION_MAX }}><textarea className="automation-description-input" rows={3} value={description} onChange={(event) => { change({ description: event.target.value }); setFieldErrors({}) }} /></Field>
        </div>
        <dl className="automation-facts">
          <dt>{t('automation.actor')}</dt><dd>{t('automation.actorName')}</dd>
          <dt>{t('automation.owner')}</dt><dd>{rule.ownerName}</dd>
          <dt>{t('automation.approver')}</dt><dd>{rule.approval ? rule.approval.approverName : t('automation.notApproved')}</dd>
          <dt>{t('automation.version')}</dt><dd>{rule.activeVersionNo ? `v${rule.activeVersionNo}` : '—'}</dd>
        </dl>
      </div>

      <p className="automation-sentence" aria-live="polite">{describeRule(definition, t, nameOf)}</p>
      {/* A schedule or due-date rule cannot be activated without a zone; any other one runs, and counts in UTC. */}
      {!definition.settings.timeZone && definition.trigger.kind !== 'SCHEDULE' && definition.trigger.kind !== 'DUE_DATE' && usesDays(definition) ? <p className="hint">{t('automation.daysAreUtc')}</p> : null}

      <div role="tablist" className="tabs automation-steps">
        {steps.map((s) => (
          <button key={s.id} type="button" role="tab" aria-selected={step === s.id} className={step === s.id ? 'tab active' : 'tab'} onClick={() => setStep(s.id)}>
            {t(s.label)}{problemsIn(s.id).length > 0 ? <span className="automation-problem-dot" aria-label={t('automation.hasProblems')}> ●</span> : null}
          </button>
        ))}
      </div>
      <ProblemList problems={problemsIn(step)} />

      {step === 'when' ? <TriggerEditor workspaceId={workspaceId} projectIds={projectIds} trigger={definition.trigger} timeZone={definition.settings.timeZone} onChange={(trigger) => edit({ ...definition, trigger })} /> : null}

      {step === 'if' ? (
        <div className="automation-step-body">
          <p className="hint">{t('automation.if.lead')}</p>
          <p className="hint">{t('automation.if.semantics')}</p>
          <Field label={t('automation.branchMode')}>
            <Select value={definition.branchMode} onChange={(event) => edit({ ...definition, branchMode: event.target.value as 'IF_ELSE' | 'ALL' })}>
              <option value="IF_ELSE">{t('automation.branchMode.IF_ELSE')}</option>
              <option value="ALL">{t('automation.branchMode.ALL')}</option>
            </Select>
          </Field>
          {definition.branches.map((branch, index) => (
            <section key={index} className="automation-branch">
              <h4>{branch.else && !branch.when ? t('automation.branch.else') : t(index === 0 ? 'automation.branch.if' : 'automation.branch.elseIf')}</h4>
              {branch.else && !branch.when ? null : branch.when ? (
                <>
                  <ConditionEditor workspaceId={workspaceId} projectIds={projectIds} allowChange={allowChange} variables={variables} contexts={isSprintEvent(definition.trigger) ? ['MATCHING'] : undefined} condition={branch.when} onChange={(when) => setBranch(index, { ...branch, when })} />
                  <Button variant="ghost" onClick={() => setBranch(index, { ...branch, when: null })}>{t('automation.filter.clear')}</Button>
                </>
              ) : (
                <>
                  <p className="hint">{t('automation.branch.always')}</p>
                  {!isSprintEvent(definition.trigger) ? (
                    <Button variant="secondary" onClick={() => setBranch(index, { ...branch, when: { op: 'all', children: [emptyLeaf()] } })}>{t('automation.filter.add')}</Button>
                  ) : definition.search ? (
                    <Button variant="secondary" onClick={() => setBranch(index, { ...branch, when: { op: 'all', children: [{ ...emptyLeaf(), context: 'MATCHING', quantifier: 'ALL' }] } })}>{t('automation.filter.add')}</Button>
                  ) : null}
                  {isSprintEvent(definition.trigger) ? <p className="hint">{t('automation.filter.sprint')}</p> : null}
                </>
              )}
              <Button variant="ghost" onClick={() => edit({ ...definition, branches: definition.branches.filter((_, i) => i !== index) })} disabled={definition.branches.length <= 1}>{t('automation.branch.remove')}</Button>
            </section>
          ))}
          <section className="automation-branch" aria-label={t('automation.search.title')}>
            <h4>{t('automation.search.title')}</h4>
            <p className="hint">{t('automation.search.lead')}</p>
            {definition.search ? (
              <>
                <ConditionEditor workspaceId={workspaceId} projectIds={projectIds} allowChange={false} variables={variables} condition={definition.search.filter} onChange={(filter) => edit({ ...definition, search: { ...definition.search!, filter } })} />
                <Field label={t('automation.search.limit')}>
                  <input type="number" min={1} max={50} value={definition.search.limit} onChange={(event) => edit({ ...definition, search: { ...definition.search!, limit: Math.min(50, Math.max(1, Number(event.target.value) || 1)) } })} />
                </Field>
                <p className="hint">{t('automation.search.variables')}</p>
                <Button variant="ghost" onClick={() => { const { search: _removed, ...rest } = definition; edit(rest as Definition) }}>{t('automation.search.remove')}</Button>
              </>
            ) : (
              <Button variant="secondary" onClick={() => edit({ ...definition, search: { filter: { op: 'all', children: [emptyLeaf()] }, limit: 20 } })}>{t('automation.search.add')}</Button>
            )}
          </section>
          <div className="automation-row-actions">
            <Button variant="secondary" disabled={definition.branches.length >= 10} onClick={() => edit({ ...definition, branches: [...definition.branches, { name: '', when: { op: 'all', children: [emptyLeaf()] }, actions: [{ kind: 'comment', params: { text: '' } }] }] })}>{t('automation.branch.add')}</Button>
            {definition.branchMode === 'IF_ELSE' && !definition.branches.some((b) => b.else) ? (
              <Button variant="ghost" onClick={() => edit({ ...definition, branches: [...definition.branches, { name: '', else: true, actions: [{ kind: 'comment', params: { text: '' } }] }] })}>{t('automation.branch.addElse')}</Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {step === 'then' ? (
        <div className="automation-step-body">
          <p className="hint">{t('automation.then.lead')}</p>
          {definition.branches.map((branch, index) => (
            <section key={index} className="automation-branch">
              <h4>{definition.branches.length > 1 ? (branch.else && !branch.when ? t('automation.branch.else') : t('automation.branch.number', { n: String(index + 1) })) : t('automation.step.then')}</h4>
              <ActionsEditor workspaceId={workspaceId} projectIds={projectIds} variables={variables} actions={branch.actions} onChange={(actions) => setBranch(index, { ...branch, actions })} />
            </section>
          ))}
        </div>
      ) : null}

      {step === 'preview' ? <PreviewPanel ruleId={ruleId} workspaceId={workspaceId} dirty={dirty} isEvent={definition.trigger.kind === 'EVENT'} projectId={projectIds[0] ?? ''} /> : null}
      {step === 'history' ? <RunHistory ruleId={ruleId} /> : null}

      {step === 'settings' ? (
        <div className="automation-step-body">
          <label className="automation-check">
            <input type="checkbox" checked={definition.settings.allowChain} onChange={(event) => edit({ ...definition, settings: { ...definition.settings, allowChain: event.target.checked } })} /> {t('automation.chain.allow')}
          </label>
          <p className="hint">{definition.settings.allowChain ? t('automation.chain.limits', { depth: String(definition.settings.maxDepth) }) : t('automation.chain.off')}</p>
          {definition.settings.allowChain ? (
            <Field label={t('automation.chain.depth')}>
              <input type="number" min={1} max={5} value={definition.settings.maxDepth} onChange={(event) => edit({ ...definition, settings: { ...definition.settings, maxDepth: Number(event.target.value) } })} />
            </Field>
          ) : null}
          <Field label={t('automation.failureNotify')} hint={t('automation.failureNotifyHint')}>
            <Select value={definition.settings.failureNotify} onChange={(event) => edit({ ...definition, settings: { ...definition.settings, failureNotify: event.target.value as Definition['settings']['failureNotify'] } })}>
              <option value="OWNER">{t('automation.failureNotify.OWNER')}</option>
              <option value="OWNER_AND_APPROVER">{t('automation.failureNotify.OWNER_AND_APPROVER')}</option>
              <option value="NONE">{t('automation.failureNotify.NONE')}</option>
            </Select>
          </Field>
          <TimeZoneField timed={definition.trigger.kind === 'SCHEDULE' || definition.trigger.kind === 'DUE_DATE'} projectIds={definition.scope.projectIds} value={definition.settings.timeZone ?? ''} onChange={(timeZone) => edit({ ...definition, settings: { ...definition.settings, timeZone } })} />
          <p className="hint">{t('automation.scope.auto', { count: definition.scope.projectIds.length })}</p>
        </div>
      ) : null}

      <footer className="automation-builder-foot">
        <DraftNotice
          draft={form}
          reread={async () => versioned((await detail.refetch({ throwOnError: true })).data!)}
          readFailed={detail.isError}
          describe={(key, value) => key === 'name'
            ? { name: t('automation.name'), latest: value.name }
            : key === 'description'
              ? { name: t('automation.description'), latest: value.description || t('draft.none') }
              : { name: t('automation.definition'), latest: describeRule(value.definition, t, nameOf) }}
        />
        {error ? <p role="alert" className="form-error">{error}</p> : null}
        {notice ? <p role="status" className="hint">{notice}</p> : null}
        {/* aria-disabled, not disabled: after a save nothing is unsaved, and a disabled button would take the focus with it. */}
        <Button variant="secondary" onClick={() => { if (dirty && !save.isPending) save.mutate() }} aria-disabled={!dirty || save.isPending}>{t('automation.save')}</Button>
        <Button variant="secondary" onClick={() => validate.mutate()} disabled={validate.isPending || dirty}>{t('automation.validate')}</Button>
        {missing ? <p className="hint">{t(`automation.notReady.${missing}`)}</p> : null}
        <Button onClick={() => void startActivation()} disabled={activate.isPending || save.isPending || missing !== null}>{rule.activeVersionNo ? t('automation.publish') : t('automation.activate')}</Button>
        {rule.state === 'ACTIVE' || rule.state === 'DISABLED' ? (
          <Button variant="ghost" onClick={() => toggle.mutate()} disabled={toggle.isPending}>{rule.state === 'ACTIVE' ? t('automation.disable') : t('automation.enable')}</Button>
        ) : null}
        {rule.state === 'DRAFT' ? null : (
          <Button variant="ghost" onClick={() => void navigate(backTo, { state: returnTo ? { returnTo } : undefined })}>{t('automation.toList')}</Button>
        )}
      </footer>

      <Dialog open={confirm !== null} title={t('automation.confirm.title')} size="md" onClose={() => setConfirm(null)}>
        {confirm ? (
          <>
            <p>{t('automation.confirm.lead')}</p>
            <ul>
              <li>{t('automation.confirm.projects', { count: confirm.scope.projectIds.length })}</li>
              <li>{t('automation.confirm.channels', { count: confirm.scope.channelIds.length })}</li>
              <li>{t('automation.confirm.disclosure', { count: confirm.scope.disclosureChannelIds.length })}</li>
            </ul>
            <p className="hint">{t('automation.confirm.approver')}</p>
            <div className="dialog-actions">
              <Button variant="ghost" data-autofocus onClick={() => setConfirm(null)}>{t('automation.cancel')}</Button>
              <Button onClick={() => activate.mutate(confirm.scopeHash)} disabled={activate.isPending}>{t('automation.confirm.approve')}</Button>
            </div>
          </>
        ) : null}
      </Dialog>
    </div>
  )
}

function ProblemList({ problems }: { problems: AutomationProblem[] }) {
  const i18n = useI18n()
  if (problems.length === 0) return null
  return (
    <ul className="automation-problems" role="alert">
      {problems.map((p, i) => {
        const place = placeOf(p.pointer, i18n)
        return <li key={`${p.pointer}-${i}`}>{place ? <><strong>{place}</strong>{' — '}</> : null}{saidProblem(p, i18n)}</li>
      })}
    </ul>
  )
}

/**
 * The zone a rule's days are counted in: a schedule or due-date rule runs in it and needs one; any other rule counts
 * the dates of its conditions and `today` in it, and in UTC without one (UI-3-A-1). The person's account zone and the project's calendar zone come first
 * (PFI-067 #8), then this browser's, then every zone; any IANA name can still be typed.
 */
function TimeZoneField({ timed, projectIds, value, onChange }: { timed: boolean; projectIds: string[]; value: string; onChange: (zone: string | null) => void }) {
  const { t } = useI18n()
  const me = useQuery(queries.me())
  const project = projectIds.length === 1 ? projectIds[0]! : ''
  const calendar = useQuery({ ...queries.projectCalendar(project), enabled: project !== '' })
  const projectZone = calendar.data?.calendar?.timeZone ?? calendar.data?.suggestion?.timeZone ?? null
  const suggested: Array<{ zone: string; source: 'account' | 'project' | 'browser' }> = []
  for (const [zone, source] of [[me.data?.timeZone ?? null, 'account'], [projectZone, 'project'], [browserZone(), 'browser']] as const) {
    if (zone && !suggested.some((s) => s.zone === zone)) suggested.push({ zone, source })
  }
  const first = new Set(suggested.map((s) => s.zone))
  return (
    <Field label={t('automation.timeZone')} hint={t(timed ? 'automation.timeZoneHint' : 'automation.timeZoneHint.optional')}>
      <input value={value} placeholder={suggested[0]?.zone} list="automation-time-zones" autoComplete="off" onChange={(event) => onChange(event.target.value || null)} />
      {/* Suggestions only: a zone the list does not know can still be typed. */}
      <datalist id="automation-time-zones">
        {suggested.map((s) => <option key={s.zone} value={s.zone} label={t(`automation.timeZone.${s.source}`, { zone: s.zone })} />)}
        {timeZones().filter((zone) => !first.has(zone)).map((zone) => <option key={zone} value={zone} />)}
      </datalist>
      <p className="hint">
        {suggested.filter((s) => s.zone !== value).map((s) => (
          <Button key={s.zone} type="button" variant="ghost" onClick={() => onChange(s.zone)}>{t(`automation.timeZone.${s.source}`, { zone: s.zone })}</Button>
        ))}
      </p>
    </Field>
  )
}
