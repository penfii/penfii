import { useUrlText } from '../../app/useUrlText'
import { TypedDialog } from '../../ui/TypedDialog'
import './automation.css'
import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import type { AutomationRuleSummary } from '@penfii/contracts'
import { api } from '../../api'
import { Badge, Button, EmptyState, Field, Select, useConfirm } from '../../design/ui'
import { CatalogPart, useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { useWorkspaceRole } from '../spaces/useWorkspaceRole'
import { isWorkspaceManager } from '../spaces/capabilities'
import { automationKeys } from './keys'
import { AssigneeSelect } from './ActionFields'
import { OwnerPicker } from './OwnerPicker'
import { RuleBuilder } from './RuleBuilder'
import { serverFieldError } from './serverFieldError'
import { suspendedNext, suspendedText } from './suspendedText'
import { RunLog } from './RunHistory'
import { useRememberedScroll } from './listScroll'
import { emptyDefinition } from './model'
import { personZone } from '../work/zonedTime'
import { focusFirstOver } from '../../ui/countedInput'
import { RULE_DESCRIPTION_MAX, RULE_NAME_MAX } from '../../ui/fieldLimits'
import { liveProjects } from '../spaces/lifecycle'
import { QueryError } from '../../ui/QueryError'
import { automationQueries } from './queries'
import { noAnswer } from '../../ui/lostAnswer'

const STATES = ['ACTIVE', 'DRAFT', 'DISABLED', 'SUSPENDED'] as const

/**
 * `/w/:id/automation` is the rule list; `/w/:id/automation/:ruleId` the Rule Builder; `/w/:id/automation/runs` the run log of every rule the
 * person manages. A direct entry lists the rules in the person's scope. Entered from Settings, the list carries `state.returnTo` and its
 * Back reopens that Settings category.
 */
export function AutomationScreen() {
  // The screen's texts are a catalog part of their own: nothing is drawn until they are in.
  return <CatalogPart name="automation"><AutomationBody /></CatalogPart>
}

function AutomationBody() {
  const { workspaceId = '', ruleId } = useParams()
  return (
    <div className="page-scroll settings-page automation-page">
      {ruleId === 'runs' ? <RunLog workspaceId={workspaceId} /> : ruleId ? <RuleBuilder workspaceId={workspaceId} ruleId={ruleId} /> : <RuleList workspaceId={workspaceId} />}
    </div>
  )
}

/** The rule whose run history was opened from the list: its link gets the focus back when the list is shown again (PFI-128). */
let openedHistory: string | null = null

function RuleList({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const returnTo = (location.state as { returnTo?: { to: string; state?: unknown } } | null)?.returnTo
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const projectId = params.get('project') ?? ''
  const state = params.get('state') ?? ''
  const q = params.get('q') ?? ''
  const space = useQuery(queries.space(workspaceId))
  const role = useWorkspaceRole(workspaceId)
  // A rule is made by a Workspace manager or the admin of a live Project; nobody else is offered the button (PFI-258).
  // A space that cannot be read leaves it, and the dialog answers as before.
  const manages = isWorkspaceManager(role) || liveProjects(space.data?.projects ?? []).some((p) => p.canManage)
  const mayCreate = space.isError || (space.data !== undefined && manages)
  const mayNot = space.data !== undefined && role !== undefined && !manages
  const [creating, setCreating] = useState(false)
  const { confirm, dialog } = useConfirm()
  const rules = useQuery(automationQueries.rules(workspaceId, { projectId, state, q }))
  const anchor = useRememberedScroll(`rules:${workspaceId}:${params.toString()}`, rules.isSuccess)
  useEffect(() => {
    if (!rules.isSuccess || openedHistory === null) return
    const link = document.querySelector<HTMLElement>(`[data-rule-history="${openedHistory}"]`)
    openedHistory = null
    link?.focus({ preventScroll: true })
  }, [rules.isSuccess])
  const refresh = () => queryClient.invalidateQueries({ queryKey: automationKeys.list(workspaceId) })
  const act = useMutation({
    mutationFn: async (a: { kind: 'duplicate' | 'delete'; rule: AutomationRuleSummary }) => {
      if (a.kind === 'duplicate') return api.duplicateAutomationRule(a.rule.id)
      return api.deleteAutomationRule(a.rule.id)
    },
    // Also after a failure: without an answer the list is where the person sees whether it was done.
    onSettled: () => void refresh(),
  })
  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }
  // The box owns what is typed; the address follows it (X2-02).
  const search = useUrlText(q, (text) => setParam('q', text))
  const projectName = (id: string | null) => (id ? (space.data?.projects.find((p) => p.id === id)?.name ?? '') : t('automation.scope.workspace'))
  return (
    <div className="automation-list" ref={anchor}>
      <header className="automation-list-head">
        {returnTo ? <Button variant="ghost" onClick={() => void navigate(returnTo.to, { state: returnTo.state })}>{t('automation.backToSettings')}</Button> : null}
        <h2>{t('automation.title')}</h2>
        <Link className="btn btn-ghost" to={`/w/${workspaceId}/automation/runs`} state={returnTo ? { returnTo } : undefined}>{t('automation.runs.open')}</Link>
        {mayCreate ? <Button onClick={() => setCreating(true)}>{t('automation.new')}</Button> : null}
      </header>
      <p className="hint">{t('automation.list.lead')}</p>
      <div className="automation-filters">
        <Field label={t('automation.search')}><input {...search} /></Field>
        <Field label={t('automation.filter.state')}>
          <Select value={state} onChange={(event) => setParam('state', event.target.value)}>
            <option value="">{t('automation.filter.all')}</option>
            {STATES.map((s) => <option key={s} value={s}>{t(`automation.state.${s}` as MessageKey)}</option>)}
          </Select>
        </Field>
        <Field label={t('automation.filter.project')}>
          <Select value={projectId} onChange={(event) => setParam('project', event.target.value)}>
            <option value="">{t('automation.filter.all')}</option>
            {(space.data?.projects ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
        </Field>
      </div>
      {rules.isPending ? <p className="hint" role="status">{t('loading')}</p> : null}
      {rules.isError ? <QueryError query={rules} message={t('automation.error.generic')} compact /> : null}
      {rules.data && rules.data.rules.length === 0 ? <EmptyState title={t('automation.empty.title')} body={t(mayNot ? 'automation.newWho' : 'automation.empty.body')} /> : null}
      {mayNot && rules.data && rules.data.rules.length > 0 ? <p className="hint">{t('automation.newWho')}</p> : null}
      {act.isError ? <p className="form-error" role="alert">{t(noAnswer(act.error) ? (act.variables.kind === 'duplicate' ? 'lost.check' : 'lost.done') : 'automation.error.generic')}</p> : null}
      <ul className="automation-rules">
        {(rules.data?.rules ?? []).map((rule) => (
          <li key={rule.id} className="automation-rule">
            <div className="automation-rule-main">
              <Link to={`/w/${workspaceId}/automation/${rule.id}`} state={{ from: `/w/${workspaceId}/automation${params.toString() ? `?${params.toString()}` : ''}`, returnTo }}>{rule.name}</Link>
              <Badge tone={rule.state === 'ACTIVE' ? 'accent' : 'neutral'}>{t(`automation.state.${rule.state}` as MessageKey)}</Badge>
              {rule.hasUnpublishedChanges ? <Badge tone="preview">{t('automation.draftChanges')}</Badge> : null}
              {rule.state === 'SUSPENDED' && rule.suspendedReason ? <span className="hint">{suspendedText(rule, t)}{suspendedNext(rule, t) ? ` ${suspendedNext(rule, t)}` : ''}</span> : null}
            </div>
            {rule.description ? <p className="hint automation-rule-description">{rule.description}</p> : null}
            <p className="hint">{[projectName(rule.projectId), `${t('automation.owner')}: ${rule.ownerName}`, rule.activeVersionNo ? `v${rule.activeVersionNo}` : ''].filter(Boolean).join(' · ')}</p>
            {rule.recentProblems.count > 0 ? (
              <p className="automation-recent">
                <span aria-hidden="true" className="automation-recent-icon">⚠</span>
                <span>{t('automation.recent.problems', { count: rule.recentProblems.count })}{rule.recentProblems.lastFinishedState === 'SUCCEEDED' ? ` ${t('automation.recent.recovered')}` : ''}</span>
                <Link
                  to={`/w/${workspaceId}/automation/${rule.id}?tab=history&result=PROBLEMS&period=7d`}
                  state={{ from: `/w/${workspaceId}/automation${params.toString() ? `?${params.toString()}` : ''}`, returnTo }}
                  aria-label={t('automation.recent.historyOf', { name: rule.name })}
                  data-rule-history={rule.id}
                  onClick={() => { openedHistory = rule.id }}
                >
                  {t('automation.recent.history')}
                </Link>
              </p>
            ) : null}
            <div className="automation-rule-actions">
              <Button variant="ghost" onClick={() => act.mutate({ kind: 'duplicate', rule })}>{t('automation.duplicate')}</Button>
              <Button
                variant="ghost"
                onClick={() => void confirm({ title: t('automation.delete.title'), body: t('automation.delete.body', { name: rule.name }), confirmLabel: t('automation.delete'), tone: 'danger' }).then((ok) => { if (ok) act.mutate({ kind: 'delete', rule }) })}
              >
                {t('automation.delete')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {dialog}
      <CreateDialog
        open={creating}
        workspaceId={workspaceId}
        defaultProject={projectId}
        isAdmin={isWorkspaceManager(role)}
        onClose={() => setCreating(false)}
        onCreated={(id) => { setCreating(false); void refresh(); void navigate(`/w/${workspaceId}/automation/${id}`, { state: { focusName: true } }) }}
      />
    </div>
  )
}

function templateText(t: ReturnType<typeof useI18n>['t'], tpl: { id: string; name: string; description: string }) {
  const name = `automation.template.${tpl.id}.name` as MessageKey
  const description = `automation.template.${tpl.id}.description` as MessageKey
  return { name: t(name) === name ? tpl.name : t(name), description: t(description) === description ? tpl.description : t(description) }
}
const templateName = (t: ReturnType<typeof useI18n>['t'], tpl: { id: string; name: string; description: string }) => templateText(t, tpl).name

function CreateDialog({ open, workspaceId, defaultProject, isAdmin, onClose, onCreated }: { open: boolean; workspaceId: string; defaultProject: string; isAdmin: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const { t, locale } = useI18n()
  const space = useQuery(queries.space(workspaceId))
  const projects = liveProjects(space.data?.projects ?? []).filter((p) => p.canManage || isAdmin)
  const [name, setName] = useState('')
  const [kind, setKind] = useState<'PROJECT' | 'WORKSPACE'>('PROJECT')
  const [project, setProject] = useState(defaultProject)
  const [picked, setPicked] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [template, setTemplate] = useState('')
  const [inputs, setInputs] = useState<Record<string, string>>({})
  const [description, setDescription] = useState('')
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; description?: string }>({})
  const [owner, setOwner] = useState<{ id: string; displayName: string } | null>(null)
  const me = useQuery({ ...queries.me(), enabled: open })
  // A new rule counts days where its maker does (UI-3 A-1); it is shown and can be changed.
  const zone = personZone(me.data?.timeZone)
  const chosen = project || projects[0]?.id || ''
  const templates = useQuery({ ...automationQueries.templates(), enabled: open })
  // A template that names another project makes a multi-project rule, which only a workspace administrator creates.
  const offered = (templates.data?.templates ?? []).filter((tpl) => isAdmin || !tpl.inputs.some((input) => input.kind === 'PROJECT'))
  const spec = offered.find((tpl) => tpl.id === template)
  const board = useQuery({ ...queries.projectBoard(chosen), enabled: open && Boolean(spec?.inputs.some((i) => i.kind === 'STATUS')) })
  const existing = useQuery({
    ...automationQueries.rules(workspaceId, { projectId: chosen }),
    enabled: open,
  })
  // A name to start from: the template's, or the project's; "2", "3" ... when a rule of that name already exists.
  const base = kind === 'WORKSPACE' ? t('automation.suggest.multi') : spec ? templateName(t, spec) : t('automation.suggest.rule', { project: projects.find((p) => p.id === chosen)?.name ?? '' }).trim()
  const taken = new Set((existing.data?.rules ?? []).map((rule) => rule.name))
  let suggestion = base
  for (let n = 2; taken.has(suggestion) && n < 100; n += 1) suggestion = `${base} ${n}`
  const queryClient = useQueryClient()
  const create = useMutation({
    mutationFn: () =>
      template && kind === 'PROJECT'
        ? api.createAutomationRuleFromTemplate(template, { locale, workspaceId, projectId: chosen, name: name.trim() || (spec ? suggestion : undefined), description: description.trim() || (spec ? templateText(t, spec).description : undefined), ownerUserId: owner?.id, inputs: spec?.inputs.some((i) => i.name === 'timeZone') ? { timeZone: zone, ...inputs } : inputs })
        : api.createAutomationRule({
        workspaceId,
        scopeKind: kind,
        projectId: kind === 'PROJECT' ? chosen : null,
        name: name.trim(),
        description: description.trim() || undefined,
        ownerUserId: owner?.id,
        definition: emptyDefinition(kind === 'PROJECT' ? [chosen] : picked, zone) as never,
      }),
    onSuccess: (rule) => { setName(''); setDescription(''); setOwner(null); onCreated(rule.id) },
    onError: (caught) => {
      const said = serverFieldError(caught)
      if (said) setFieldErrors({ [said.field]: said.message })
      else {
        if (noAnswer(caught)) void queryClient.invalidateQueries({ queryKey: automationKeys.list(workspaceId) })
        setError(t(noAnswer(caught) ? 'lost.check' : 'automation.error.generic'))
      }
    },
  })
  // Where the template's Ticket is assigned: the other Project it makes a Ticket in, or else the chosen one.
  const target = spec?.inputs.find((input) => input.kind === 'PROJECT')
  const assigneeProjects = [(target && inputs[target.name]) || chosen].filter(Boolean)
  const needed = (spec?.inputs ?? []).filter((i) => i.required).every((i) => Boolean(inputs[i.name]))
  const ready = (name.trim().length > 0 || template !== '') && (kind === 'PROJECT' ? chosen !== '' : picked.length > 0) && needed
  return (
    <TypedDialog open={open} title={t('automation.new')} size="md" onClose={onClose}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); if (focusFirstOver(event.currentTarget)) return; if (ready) create.mutate() }}>
        <Field label={t('automation.name')} hint={t('automation.name.hint')} error={fieldErrors.name} limit={{ value: name, max: RULE_NAME_MAX }}><input value={name} onChange={(event) => { setName(event.target.value); setFieldErrors({}) }} data-autofocus /></Field>
        {name.trim() === '' && suggestion ? (
          <p className="hint">
            {t('automation.suggest.lead')} <Button type="button" variant="ghost" onClick={() => setName(suggestion)}>{suggestion}</Button>
          </p>
        ) : null}
        <Field label={t('automation.description')} error={fieldErrors.description} limit={{ value: description, max: RULE_DESCRIPTION_MAX }}><textarea className="automation-description-input" rows={3} value={description} onChange={(event) => { setDescription(event.target.value); setFieldErrors({}) }} /></Field>
        <div>
          <OwnerPicker workspaceId={workspaceId} projectId={kind === 'PROJECT' && !spec?.inputs.some((input) => input.kind === 'PROJECT') ? chosen || null : null} taken={new Set(owner ? [owner.id] : [])} label={t('automation.owner.choose')} onPick={setOwner} />
          <p className="hint">{owner ? t('automation.owner.chosen', { name: owner.displayName }) : t('automation.owner.recommend', { name: me.data?.displayName ?? '' })} {owner ? <Button type="button" variant="ghost" onClick={() => setOwner(null)}>{t('automation.owner.reset')}</Button> : null}</p>
          <p className="hint">{t('automation.owner.distinct')}</p>
        </div>
        {isAdmin ? (
          <Field label={t('automation.scope')}>
            <Select value={kind} onChange={(event) => setKind(event.target.value as 'PROJECT' | 'WORKSPACE')}>
              <option value="PROJECT">{t('automation.scope.project')}</option>
              <option value="WORKSPACE">{t('automation.scope.multi')}</option>
            </Select>
          </Field>
        ) : null}
        {kind === 'PROJECT' ? (
          <Field label={t('automation.filter.project')}>
            <Select value={chosen} onChange={(event) => setProject(event.target.value)}>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          </Field>
        ) : (
          <fieldset className="automation-options">
            <legend>{t('automation.scope.pick')}</legend>
            {projects.map((p) => (
              <label key={p.id}><input type="checkbox" checked={picked.includes(p.id)} onChange={(event) => setPicked(event.target.checked ? [...picked, p.id] : picked.filter((x) => x !== p.id))} /> {p.name}</label>
            ))}
            <p className="hint">{t('automation.scope.multiHint')}</p>
          </fieldset>
        )}
        {kind === 'PROJECT' && offered.length > 0 ? (
          <Field label={t('automation.template')} hint={t('automation.template.hint')}>
            <Select value={template} onChange={(event) => { setTemplate(event.target.value); setInputs({}) }}>
              <option value="">{t('automation.template.none')}</option>
              {offered.map((tpl) => <option key={tpl.id} value={tpl.id}>{templateName(t, tpl)}</option>)}
            </Select>
          </Field>
        ) : null}
        {spec ? <p className="hint">{templateText(t, spec).description}</p> : null}
        {spec?.inputs.some((input) => input.kind === 'PROJECT') ? <p className="hint">{t('automation.template.crossProject')}</p> : null}
        {spec?.inputs.map((input) =>
          input.kind === 'STATUS' ? (
            <Field key={input.name} label={t(`automation.template.input.${input.name}` as MessageKey)}>
              <Select value={inputs[input.name] ?? ''} onChange={(event) => setInputs({ ...inputs, [input.name]: event.target.value })}>
                <option value="">{t('automation.choose')}</option>
                {(board.data?.states ?? []).map((st) => <option key={st.id} value={st.id}>{st.name}</option>)}
              </Select>
            </Field>
          ) : input.kind === 'PROJECT' ? (
            <Field key={input.name} label={t(`automation.template.input.${input.name}` as MessageKey)}>
              <Select value={inputs[input.name] ?? ''} onChange={(event) => setInputs({ ...inputs, [input.name]: event.target.value })}>
                <option value="">{t('automation.choose')}</option>
                {liveProjects(space.data?.projects ?? []).filter((p) => p.id !== chosen).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
            </Field>
          ) : input.kind === 'CHANNEL' ? (
            <Field key={input.name} label={t(`automation.template.input.${input.name}` as MessageKey)}>
              <Select value={inputs[input.name] ?? ''} onChange={(event) => setInputs({ ...inputs, [input.name]: event.target.value })}>
                <option value="">{t('automation.choose')}</option>
                {(space.data?.channels ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
          ) : input.kind === 'USER' ? (
            <AssigneeSelect key={input.name} workspaceId={workspaceId} projectIds={assigneeProjects} label={t(`automation.template.input.${input.name}` as MessageKey)} value={inputs[input.name] ?? ''} onPick={(id) => setInputs({ ...inputs, [input.name]: id })} />
          ) : (
            <Field key={input.name} label={t(`automation.template.input.${input.name}` as MessageKey)}>
              <input value={inputs[input.name] ?? (input.name === 'timeZone' ? zone : '')} onChange={(event) => setInputs({ ...inputs, [input.name]: event.target.value })} />
            </Field>
          ),
        )}
        <div className="dialog-actions">
          {error ? <p role="alert" className="form-error">{error}</p> : null}
          <Button type="button" variant="ghost" onClick={onClose}>{t('automation.cancel')}</Button>
          <Button type="submit" disabled={!ready || create.isPending}>{t('automation.create')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}
