import { useState } from 'react'
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { AutomationRunList } from '@penfii/contracts'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import { api } from '../../api'
import { Badge, Button, Field, Select } from '../../design/ui'
import { formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { automationKeys } from './keys'
import { useRememberedScroll } from './listScroll'
import { ACTIONS } from './model'
import { reasonFor } from './runReasons'
import { QueryError, lostRead } from '../../ui/QueryError'
import { automationQueries } from './queries'
import { noAnswer } from '../../ui/lostAnswer'

const GOOD = new Set(['SUCCEEDED', 'NO_MATCH'])
const RESULTS = ['SUCCEEDED', 'NO_MATCH', 'PARTIAL', 'FAILED', 'BLOCKED_PERMISSION', 'BLOCKED_WORKFLOW', 'BLOCKED_MAPPING', 'BLOCKED_LOOP', 'QUEUED', 'RUNNING', 'SKIPPED', 'CANCELED'] as const
/** "Failures and blocks" is the server's `PROBLEMS`: the results that need action, listed together (PFI-128). */
const PROBLEMS = 'PROBLEMS'
const PERIODS = { '1d': 24, '7d': 24 * 7, '30d': 24 * 30 } as const
type Period = keyof typeof PERIODS

/** The start of a period ending now; the end is open. */
const since = (period: string) => (period in PERIODS ? new Date(Date.now() - PERIODS[period as Period] * 3_600_000).toISOString() : undefined)

type Filters = { result: string; period: string; rule: string }

/** Result, period (and rule) filters live in the address, so a reload or Back returns to the same list. */
function useFilters(): [Filters, (key: keyof Filters, value: string) => void] {
  const [params, setParams] = useSearchParams()
  const filters = { result: params.get('result') ?? '', period: params.get('period') ?? '', rule: params.get('rule') ?? '' }
  const set = (key: keyof Filters, value: string) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value)
    else next.delete(key)
    setParams(next, { replace: true })
  }
  return [filters, set]
}

function FilterBar({ filters, set, rules }: { filters: Filters; set: (key: keyof Filters, value: string) => void; rules?: Array<{ id: string; name: string }> }) {
  const { t } = useI18n()
  return (
    <div className="automation-filters">
      {rules ? (
        <Field label={t('automation.runs.filter.rule')}>
          <Select value={filters.rule} onChange={(event) => set('rule', event.target.value)}>
            <option value="">{t('automation.filter.all')}</option>
            {rules.map((rule) => <option key={rule.id} value={rule.id}>{rule.name}</option>)}
          </Select>
        </Field>
      ) : null}
      <Field label={t('automation.runs.filter.result')}>
        <Select value={filters.result} onChange={(event) => set('result', event.target.value)}>
          <option value="">{t('automation.filter.all')}</option>
          <option value={PROBLEMS}>{t('automation.run.PROBLEMS')}</option>
          {RESULTS.map((state) => <option key={state} value={state}>{t(`automation.run.${state}` as MessageKey)}</option>)}
        </Select>
      </Field>
      <Field label={t('automation.runs.filter.period')}>
        <Select value={filters.period} onChange={(event) => set('period', event.target.value)}>
          <option value="">{t('automation.filter.all')}</option>
          {(Object.keys(PERIODS) as Period[]).map((period) => <option key={period} value={period}>{t(`automation.runs.period.${period}` as MessageKey)}</option>)}
        </Select>
      </Field>
    </div>
  )
}

/** The rule's runs, newest first, with result and period filters, each openable to its steps. */
export function RunHistory({ ruleId }: { ruleId: string }) {
  const [filters, set] = useFilters()
  const runs = useQuery(automationQueries.runs(ruleId, filters.result, filters.period, () => since(filters.period)))
  const anchor = useRememberedScroll(`rule-runs:${ruleId}:${filters.result}:${filters.period}`, runs.isSuccess)
  return (
    <div ref={anchor}>
      <FilterBar filters={filters} set={set} />
      <Runs query={runs} filtered={Boolean(filters.result || filters.period)} invalidate={automationKeys.runs(ruleId)} />
    </div>
  )
}

/** The runs of every rule the person manages in the Workspace; a run names its rule and opens it. */
export function RunLog({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const location = useLocation()
  const [filters, set] = useFilters()
  const rules = useQuery(automationQueries.rules(workspaceId))
  const runs = useQuery(automationQueries.workspaceRuns(workspaceId, filters.rule, filters.result, filters.period, () => since(filters.period)))
  const anchor = useRememberedScroll(`run-log:${workspaceId}:${filters.rule}:${filters.result}:${filters.period}`, runs.isSuccess)
  const from = `${location.pathname}${location.search}`
  const returnTo = (location.state as { returnTo?: unknown } | null)?.returnTo
  return (
    <div className="automation-list" ref={anchor}>
      <header className="automation-list-head">
        <Link className="btn btn-ghost" to={`/w/${workspaceId}/automation`} state={returnTo ? { returnTo } : undefined}>{t('automation.back')}</Link>
        <h2>{t('automation.runs.title')}</h2>
      </header>
      <p className="hint">{t('automation.runs.lead')}</p>
      <FilterBar filters={filters} set={set} rules={rules.data?.rules} />
      <Runs query={runs} filtered={Boolean(filters.rule || filters.result || filters.period)} invalidate={automationKeys.workspaceRuns(workspaceId)} ruleLink={(ruleId) => ({ to: `/w/${workspaceId}/automation/${ruleId}`, state: { from, returnTo } })} />
    </div>
  )
}

type RunsQuery = UseQueryResult<AutomationRunList>

function Runs({ query, filtered, invalidate, ruleLink }: { query: RunsQuery; filtered: boolean; invalidate: readonly unknown[]; ruleLink?: (ruleId: string) => { to: string; state: unknown } }) {
  const { t, locale } = useI18n()
  const [open, setOpen] = useState<string | null>(null)
  if (query.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(query) || !query.data) return <QueryError query={query} message={t('automation.error.generic')} compact />
  if (query.data.runs.length === 0) return <p className="hint">{filtered ? t('automation.runs.noMatch') : t('automation.history.empty')}</p>
  return (
    <ul className="automation-rules">
      {query.data.runs.map((run) => (
        <li key={run.id} className="automation-rule">
          <div className="automation-rule-main">
            <Badge tone={GOOD.has(run.state) ? 'accent' : 'neutral'}>{t(`automation.run.${run.state}` as MessageKey)}</Badge>
            {ruleLink ? <Link to={ruleLink(run.ruleId).to} state={ruleLink(run.ruleId).state}>{run.ruleName}</Link> : null}
            {/* A target the viewer may not read is named as such, never as "no ticket" (design §History, 비공개 대상). */}
            {run.targetHidden ? <span title={t('automation.history.privateTargetHint')}><Badge tone="neutral">{t('automation.history.privateTarget')}</Badge></span> : <span>{run.targetTicketKey ?? t('automation.history.noTicket')}{run.targetTrashed ? <> <Badge tone="neutral">{t('automation.history.trashed')}</Badge></> : null}</span>}
            <span className="hint">{formatStamp(run.createdAt, locale)} · {t(`automation.trigger.${run.triggerKind}` as MessageKey)}{run.versionNo ? ` · v${run.versionNo}` : ''}{run.triggeredByName ? ` · ${run.triggeredByName}` : ''}</span>
            {run.stateReason ? <Reason code={run.stateReason} /> : null}
            <Button variant="ghost" aria-expanded={open === run.id} onClick={() => setOpen(open === run.id ? null : run.id)}>{t('automation.history.steps')}</Button>
          </div>
          {open === run.id ? <RunSteps runId={run.id} invalidate={invalidate} /> : null}
        </li>
      ))}
    </ul>
  )
}

function RunSteps({ runId, invalidate }: { runId: string; invalidate: readonly unknown[] }) {
  const { t } = useI18n()
  const { workspaceId } = useParams()
  const queryClient = useQueryClient()
  const detail = useQuery(automationQueries.run(runId))
  const retry = useMutation({
    mutationFn: () => api.retryAutomationRun(runId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: invalidate })
      void queryClient.invalidateQueries({ queryKey: automationKeys.run(runId) })
    },
  })
  if (!detail.data) return detail.isError ? <QueryError query={detail} compact /> : <p className="hint" role="status">{t('loading')}</p>
  const { steps, canRetry, run } = detail.data
  // A run that has ended runs nothing more. A step it left RUNNING may or may not have made its change (PFI-309).
  const ended = run.state !== 'QUEUED' && run.state !== 'RUNNING'
  const shownState = (state: string) => (!ended ? state : state === 'RUNNING' ? 'UNCONFIRMED' : state === 'PENDING' ? 'NOT_RUN' : state)
  const unconfirmed = ended && steps.some((step) => step.state === 'RUNNING')
  return (
    <div className="automation-run-steps">
      {run.targetTrashed ? <p className="hint">{t('automation.history.trashedTarget', { key: run.targetTicketKey ?? '' })} <Badge tone="neutral">{t('automation.history.trashed')}</Badge></p> : null}
      <ol>
        {steps.map((step) => (
          <li key={step.stepNo}>
            <strong>{KNOWN_ACTIONS.has(step.actionKind) ? t(`automation.action.${step.actionKind}` as MessageKey) : step.actionKind}</strong> — {t(`automation.step.state.${shownState(step.state)}` as MessageKey)}
            {step.errorCode ? <Reason code={step.errorCode} actionKind={step.actionKind} /> : null}
            {step.masked ? <> <Badge tone="neutral">{t('automation.history.stepMasked')}</Badge></> : null}
            {shownState(step.state) === 'UNCONFIRMED' ? <p className="hint">{t('automation.history.unconfirmedHint')}</p> : null}
          </li>
        ))}
      </ol>
      {steps.length === 0 ? <p className="hint">{t('automation.history.noSteps')}</p> : null}
      {steps.some((step) => step.masked) ? <p className="hint">{t('automation.history.maskedCount', { count: steps.filter((step) => step.masked).length })}</p> : null}
      {unconfirmed && run.targetTicketKey && !run.targetHidden && !run.targetTrashed ? <p><Link className="btn btn-secondary" to={`/w/${workspaceId}/tickets/${run.targetTicketKey}`}>{t('automation.history.openTarget')}</Link></p> : null}
      {/* The reasons "cannot retry" gives are not the reason here; the step's own sentence is (PFI-309). */}
      {unconfirmed ? null : <p className="hint">{canRetry ? t('automation.history.retryHint') : t('automation.history.noRetry')}</p>}
      <Button variant="secondary" disabled={!canRetry || retry.isPending} onClick={() => retry.mutate()}>{t('automation.history.retry')}</Button>
      {retry.isError ? <p role="alert" className="form-error">{t(noAnswer(retry.error) ? 'lost.done' : 'automation.error.generic')}</p> : null}
    </div>
  )
}

const KNOWN_ACTIONS = new Set<string>(ACTIONS.map((action) => action.kind))

/** A run's or a step's error code as a sentence, with the code kept beside it for whoever looks into it (PR-19). */
function Reason({ code, actionKind }: { code: string; actionKind?: string }) {
  const { t } = useI18n()
  const reason = reasonFor(code, actionKind)
  if (!reason) return <> <code>{code}</code></>
  return <span className="automation-reason"> {t(reason.key, reason.vars)} <code className="hint">{code}</code></span>
}
