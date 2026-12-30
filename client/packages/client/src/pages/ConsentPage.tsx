import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { isApiError, isNotFound, isUnauthorized } from '@penfii/api-client'
import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { api } from '../api'
import { canRestore, dropSelection, saveSelection, selectionFor } from '../app/consentSelection'
import { takeReturn } from '../app/returnTo'
import { Button } from '../design/ui'
import { LocaleToggle, useI18n, CatalogPart } from '../i18n/I18nProvider'
import type { MessageKey } from '../i18n/messages'
import { useReauth, useSession } from '../modules/identity'
import { ConnectSteps } from '../modules/identity/ConnectSteps'
import { McpPolicyNotices } from '../modules/identity/McpPolicyNotices'
import { queries } from '../data/queries'
import {
  chosenScopes,
  countSelection,
  coveringChoice,
  defaultSelection,
  groupScopes,
  groupState,
  includedBy,
  inclusions,
  isKnownScope,
  toggleGroup,
  toggleScope,
  type ConsentScope,
  type KnownScope,
} from './consentModel'
import { lostRead } from '../ui/QueryError'
import './consent.css'

/** What a requested scope adds beyond plain editing, said next to it so a group does not read as "edit Tickets" only. */
const TAGS: Partial<Record<KnownScope, MessageKey>> = {
  'doc:write': 'consent.tag.sharing',
  'conversation:write': 'consent.tag.members',
  'project:write': 'consent.tag.settings',
  'workspace:write': 'consent.tag.settings',
  'member:write': 'consent.tag.invites',
  'team:write': 'consent.tag.org',
  'admin:read': 'consent.tag.admin',
}

const DOMAINS = new Set(['workspace', 'member', 'search', 'ticket', 'project', 'doc', 'conversation', 'file', 'plan', 'personal', 'team', 'admin'])
const INTENTS = new Set(['read', 'write', 'manage', 'delete'])

/** A failure that says nothing about the request: no answer, an aborted or blocked request, 429, 5xx. */
function isTransient(caught: unknown): boolean {
  return !isApiError(caught) || caught.status === 0 || caught.status === 429 || caught.status >= 500
}

type Outcome = { kind: 'leaving'; approve: boolean; target: string } | { kind: 'gone' } | { kind: 'unknown' }
type Failure = 'retry' | 'unconfirmed' | 'generic'
type Notice = 'restoredProvider' | 'restoredLogin' | 'reset'

/**
 * `/consent?request=<id>`: the person decides what a connected application may do. The server validated the
 * request and holds everything that matters; this page only shows it and posts the decision. Scopes can be
 * removed here, never added, and what is posted is exactly what was checked when Allow was selected.
 *
 * The choice survives what takes the person away from the page (a provider confirming it is them, a sign-in
 * after the session ended) only under the conditions of `consentSelection`, and is then shown, never sent:
 * the person selects Allow again.
 */
export function ConsentPage() {
  // The screen's texts are a catalog part (`consent`): nothing is drawn until they are in.
  return <CatalogPart name="consent"><ConsentPageBody /></CatalogPart>
}

function ConsentPageBody() {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const id = params.get('request') ?? ''
  const view = useQuery({ ...queries.oauthRequest(id), enabled: id !== '' })
  const me = useSession()
  // The current session's last proof, read fresh when the page opens: what a kept choice is checked against, and
  // the point a choice kept from now on must be proved after.
  const sessions = useQuery({ ...queries.sessions(), enabled: view.isSuccess, refetchOnMount: 'always' })
  const sessionsSettled = sessions.isError || (sessions.isFetchedAfterMount && !sessions.isFetching)
  const [selected, setSelected] = useState<Set<string> | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [busy, setBusy] = useState<'allow' | 'deny' | null>(null)
  const [open, setOpen] = useState({ reading: false, changes: false })
  const prepared = useRef(false)
  const sending = useRef(false)
  /** A decision went out and its answer was lost, and the request has not been seen open since. */
  const uncertain = useRef(false)
  const baseline = useRef<{ known: boolean; value: string | null }>({ known: false, value: null })
  const pending = useRef<string[]>([])
  const allowRef = useRef<HTMLButtonElement>(null)
  const pickOneId = useId()

  const data = view.data
  const user = me.data
  const counts = data && selected ? countSelection(data.scopes, selected) : { total: 0, reading: 0, changes: 0, risky: 0 }

  function keep(reason: 'provider' | 'submit', scopes: string[]) {
    if (!data || !user) return
    saveSelection({
      requestId: data.id,
      userId: user.id,
      clientId: data.clientId,
      scopes,
      savedAt: Date.now(),
      reason,
      reauthBefore: baseline.current.value,
      reauthKnown: baseline.current.known,
    })
  }

  const riskyNames = data ? data.scopes.filter((scope) => scope.highRisk && pending.current.includes(scope.scope)).map((scope) => scopeLabel(scope.scope)) : []
  const pendingCounts = data ? countSelection(data.scopes, new Set(pending.current)) : counts
  const { run, dialog } = useReauth({
    lead: riskyNames.length > 0 ? t('consent.reauthLead', { names: riskyNames.join(t('consent.listJoin')) }) : undefined,
    passwordNote: t('consent.reauthPasswordNote', { reading: pendingCounts.reading, changes: pendingCounts.changes, risky: pendingCounts.risky }),
    providerNote: t('consent.reauthProviderNote'),
    beforeProviderLeave: () => keep('provider', pending.current),
  })

  // Arrived through the login page: the remembered way back has served its purpose.
  useEffect(() => {
    takeReturn()
  }, [])

  // The first choice: reading only, or a kept choice when it may be shown again. Decided once per page.
  useEffect(() => {
    if (prepared.current || !data || !user || !sessionsSettled) return
    prepared.current = true
    const mine = sessions.data?.items.find((session) => session.current)
    baseline.current = { known: mine !== undefined, value: mine?.lastReauthAt ?? null }
    let next = defaultSelection(data.scopes)
    let said: Notice | null = null
    const saved = selectionFor(data.id)
    if (saved) {
      const context = { requestId: data.id, userId: user.id, clientId: data.clientId, expiresAt: data.expiresAt, currentReauthAt: baseline.current.value, now: Date.now() }
      if (baseline.current.known && canRestore(saved, context)) {
        const requested = new Set(data.scopes.map((scope) => scope.scope))
        next = new Set(saved.scopes.filter((scope) => requested.has(scope)))
        said = saved.reason === 'provider' ? 'restoredProvider' : 'restoredLogin'
      } else if (saved.reason === 'provider') {
        said = 'reset'
      }
      dropSelection()
    }
    setSelected(next)
    setNotice(said)
    // A provider that did not confirm the person comes back with its reason in the address; the page has said it.
    // `reauth_stale` is said by `ReauthStale` (it may still be loading) and leaves the address when that is closed.
    if (params.has('auth_error') && params.get('auth_error') !== 'reauth_stale') {
      const kept = new URLSearchParams(params)
      kept.delete('auth_error')
      setParams(kept, { replace: true })
    }
  }, [data, user, sessionsSettled, sessions.data, params, setParams])

  // A restored choice is ready to be allowed: the button that does it gets the focus.
  useEffect(() => {
    if (notice === 'restoredProvider' || notice === 'restoredLogin') allowRef.current?.focus()
  }, [notice])

  function scopeLabel(scope: string): string {
    return isKnownScope(scope) ? t(`consent.scope.${scope}` as MessageKey) : scope
  }

  /** "티켓 작성·조회" / "writing and viewing Tickets": the scopes of one domain named together. */
  function scopeNames(scopes: readonly string[]): string {
    const byDomain = new Map<string, string[]>()
    for (const scope of scopes) {
      const [domain = scope, intent = ''] = scope.split(':')
      byDomain.set(domain, [...(byDomain.get(domain) ?? []), intent])
    }
    return [...byDomain]
      .map(([domain, intents]) =>
        t('consent.scopeName', {
          domain: DOMAINS.has(domain) ? t(`consent.domain.${domain}` as MessageKey) : domain,
          intents: intents.map((intent) => (INTENTS.has(intent) ? t(`consent.intent.${intent}` as MessageKey) : intent)).join(t('consent.intentJoin')),
        }),
      )
      .join(t('consent.listJoin'))
  }

  function short(scope: string): string {
    return isKnownScope(scope) && scope !== 'project:manage' && scope !== 'doc:delete' ? t(`consent.short.${scope}` as MessageKey) : scopeLabel(scope)
  }

  async function failed(caught: unknown) {
    // The session ended: the app takes the person to sign in, and the choice kept for Allow waits for the way back.
    if (isUnauthorized(caught)) return
    if (isNotFound(caught)) {
      dropSelection()
      setOutcome({ kind: uncertain.current ? 'unknown' : 'gone' })
      return
    }
    if (!isTransient(caught)) {
      dropSelection()
      setFailure('generic')
      return
    }
    // No answer: ask whether the request is still undecided before offering to send the same choice again.
    uncertain.current = true
    try {
      await api.consentRequest(id)
      uncertain.current = false
      setFailure('retry')
    } catch (again) {
      if (isUnauthorized(again)) return
      if (isNotFound(again)) {
        // Decided (perhaps by the request whose answer was lost), expired, or not this person's: nobody can tell.
        dropSelection()
        setOutcome({ kind: 'unknown' })
        return
      }
      setFailure('unconfirmed')
    }
  }

  async function decide(approve: boolean) {
    if (sending.current || !data || !selected) return
    sending.current = true
    const scopes = approve ? chosenScopes(data.scopes, selected) : []
    pending.current = scopes
    // Kept before it is sent: a session that ended meanwhile sends the person to sign in, and back to this choice.
    if (approve) keep('submit', scopes)
    setBusy(approve ? 'allow' : 'deny')
    setFailure(null)
    setNotice(null)
    try {
      const target = await run(() => api.consentDecision(id, { approve, scopes }))
      if (target === undefined) {
        // The confirmation was closed: nothing was sent again, and the choice stays on the page.
        dropSelection()
        return
      }
      dropSelection()
      setOutcome({ kind: 'leaving', approve, target })
      window.location.assign(target)
    } catch (caught) {
      await failed(caught)
    } finally {
      sending.current = false
      setBusy(null)
    }
  }

  if (outcome?.kind === 'leaving') {
    return (
      <ConsentFrame>
        <section className="card consent-card consent-end" role="status">
          {outcome.approve ? (
            <>
              <h1>{t('consent.returning', { client: data?.clientName ?? '' })}</h1>
              <p className="field-hint">{t('consent.returningHint')}</p>
            </>
          ) : (
            <>
              <h1>{t('consent.deniedTitle')}</h1>
              <p className="field-hint">
                {t('consent.deniedHint')}
                {data?.replacesExisting ? ` ${t('consent.deniedKeeps')}` : ''}
              </p>
            </>
          )}
        </section>
      </ConsentFrame>
    )
  }
  if (outcome || id === '' || (view.isError && isNotFound(view.error))) {
    const unknown = outcome?.kind === 'unknown'
    return (
      <ConsentFrame>
        <section className="card consent-card consent-end">
          <h1>{t(unknown ? 'consent.unknownTitle' : 'consent.expiredTitle')}</h1>
          <p>{t(unknown ? 'consent.unknown' : 'consent.expired')}</p>
          <CloseWindow />
        </section>
      </ConsentFrame>
    )
  }
  if (lostRead(view) || lostRead(me)) {
    return (
      <ConsentFrame>
        <section className="card consent-card consent-end">
          <p role="alert" className="form-error">{t('consent.loadFailed')}</p>
          <div className="row-actions">
            <Button type="button" variant="secondary" onClick={() => void (lostRead(view) ? view.refetch() : me.refetch())}>{t('consent.retry')}</Button>
          </div>
        </section>
      </ConsentFrame>
    )
  }
  if (!data || !user || selected === null) {
    return (
      <ConsentFrame>
        <p className="center-note consent-checking" role="status">{t('consent.checking')}</p>
      </ConsentFrame>
    )
  }

  const groups = groupScopes(data.scopes)
  const locked = busy !== null
  const chosen = chosenScopes(data.scopes, selected)
  const included = inclusions(chosen)
  const tags = [...new Set(groups.changes.map((scope) => (isKnownScope(scope.scope) ? TAGS[scope.scope] : undefined)).filter((key): key is MessageKey => key !== undefined))]

  const renderRow = (scope: ConsentScope) => {
    const checked = selected.has(scope.scope)
    const includes = includedBy(scope.scope)
    const covering = coveringChoice(scope.scope, selected)
    const tag = isKnownScope(scope.scope) ? TAGS[scope.scope] : undefined
    return (
      <li key={scope.scope} className="consent-row" data-checked={checked || undefined}>
        <label>
          <input type="checkbox" checked={checked} disabled={locked} onChange={() => setSelected(toggleScope(scope.scope, selected))} />
          <span className="consent-row-text">
            <span className="consent-row-label">{scopeLabel(scope.scope)}</span>
            <span className="consent-row-meta">
              <code>{scope.scope}</code>
              {includes.length > 0 ? <span className="consent-included">{t('consent.includes', { names: scopeNames(includes) })}</span> : null}
              {covering ? <span className="consent-included">{t('consent.coveredBy', { name: scopeNames([covering]) })}</span> : null}
            </span>
          </span>
          {tag ? <span className="badge badge-accent consent-tag">{t(tag)}</span> : null}
        </label>
      </li>
    )
  }

  return (
    <ConsentFrame>
      <section className="card consent-card" aria-busy={locked || undefined}>
        <ConnectSteps current={2} />
        <header className="consent-head">
          <span className="consent-app-mark" aria-hidden="true">{data.clientName.trim().charAt(0).toUpperCase() || '?'}</span>
          <div>
            <h1>{t('consent.title', { client: data.clientName })}</h1>
            <p className="field-hint">{t('consent.returnsTo', { host: data.redirectHost })}</p>
          </div>
        </header>
        <div className="consent-account">
          <p>{t('consent.account', { name: user.displayName, email: user.email })}</p>
          <p className="field-hint">{t('consent.switchAccount')}</p>
        </div>
        <div className="consent-source">
          <p>
            {data.clientKind === 'cimd' && data.clientHost
              ? t('consent.source.cimd', { host: data.clientHost })
              : data.clientKind === 'dcr'
                ? t('consent.source.dcr')
                : t('consent.source.other')}
          </p>
          {data.loopback ? <p>{t('consent.loopback')}</p> : null}
        </div>
        <McpPolicyNotices />
        {data.replacesExisting ? <p className="consent-warning" role="note">{t('consent.replaces')}</p> : null}
        {notice === 'reset' ? <p className="consent-notice" role="status">{t('consent.reset')}</p> : null}
        {notice === 'restoredProvider' || notice === 'restoredLogin' ? (
          <div className="consent-notice consent-notice-ok" role="status">
            <strong>{t(notice === 'restoredProvider' ? 'consent.restoredProviderTitle' : 'consent.restoredLoginTitle')}</strong>
            <span>{t(notice === 'restoredProvider' ? 'consent.restoredProvider' : 'consent.restoredLogin')}</span>
          </div>
        ) : null}

        <h2 className="consent-section-title">
          {t('consent.permissions')} <span className="field-hint">{t('consent.permissionsHint')}</span>
        </h2>
        {groups.reading.length > 0 ? (
          <ScopeGroup
            title={t('consent.group.reading')}
            summary={t('consent.group.readingSummary', { items: groups.reading.map((scope) => short(scope.scope)).join(t('consent.listJoin')) })}
            members={groups.reading}
            selected={selected}
            locked={locked}
            open={open.reading}
            onOpen={() => setOpen((current) => ({ ...current, reading: !current.reading }))}
            onChange={setSelected}
            renderRow={renderRow}
          />
        ) : null}
        {groups.changes.length > 0 ? (
          <ScopeGroup
            title={t('consent.group.changes')}
            summary={groups.changes.map((scope) => short(scope.scope)).join(t('consent.listJoin'))}
            hint={`${t('consent.changesHint')}${tags.length > 0 ? ` ${t('consent.changesTags', { tags: tags.map((key) => t(key)).join(t('consent.tagJoin')) })}` : ''}`}
            members={groups.changes}
            selected={selected}
            locked={locked}
            open={open.changes}
            onOpen={() => setOpen((current) => ({ ...current, changes: !current.changes }))}
            onChange={setSelected}
            renderRow={renderRow}
          />
        ) : null}
        {groups.risky.length > 0 ? (
          <section className="consent-risky" aria-labelledby="consent-risky-title">
            <h2 id="consent-risky-title" className="consent-risky-title">{t('consent.risky')}</h2>
            <p className="field-hint">{t('consent.riskyHint')}</p>
            <ul className="consent-risky-list">
              {groups.risky.map((scope) => {
                const checked = selected.has(scope.scope)
                const includes = includedBy(scope.scope)
                const impact = isKnownScope(scope.scope) && (scope.scope === 'doc:delete' || scope.scope === 'project:manage') ? t(`consent.impact.${scope.scope}`) : ''
                return (
                  <li key={scope.scope} className="consent-risky-row" data-checked={checked || undefined}>
                    <label>
                      <input type="checkbox" checked={checked} disabled={locked} onChange={() => setSelected(toggleScope(scope.scope, selected))} />
                      <span className="consent-row-text">
                        <span className="consent-risky-name">
                          <span className="consent-row-label">{scopeLabel(scope.scope)}</span>
                          <span className="badge consent-recent">{t('consent.recentAuth')}</span>
                        </span>
                        <span className="consent-risky-impact">
                          {impact ? `${impact} ` : ''}
                          {includes.length > 0 ? t('consent.includesSentence', { names: scopeNames(includes) }) : t('consent.includesNothing')}
                        </span>
                        <code>{scope.scope}</code>
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          </section>
        ) : null}

        <div className="consent-decision">
          {failure ? (
            <div className="consent-failure" role="alert">
              <strong>{t('consent.failedTitle')}</strong>
              <span>{t(failure === 'retry' ? 'consent.failedRetry' : failure === 'unconfirmed' ? 'consent.failedUnconfirmed' : 'error.generic')}</span>
            </div>
          ) : null}
          <div className="consent-decision-bar">
            <p className="consent-summary" aria-live="polite">
              <strong>{t('consent.summary', { count: counts.total })}</strong>{' '}
              <span>{t('consent.summaryKinds', { reading: counts.reading, changes: counts.changes, risky: counts.risky })}</span>
            </p>
            <div className="consent-actions">
              <Button type="button" variant="secondary" disabled={locked} onClick={() => void decide(false)}>
                {busy === 'deny' ? t('consent.denying') : t('consent.deny')}
              </Button>
              <button
                ref={allowRef}
                type="button"
                className="btn btn-primary"
                disabled={locked || counts.total === 0}
                aria-describedby={counts.total === 0 ? pickOneId : undefined}
                onClick={() => void decide(true)}
              >
                {busy === 'allow' ? t('consent.allowing') : failure === 'retry' || failure === 'unconfirmed' ? t('consent.allowAgain') : t('consent.allow')}
              </button>
            </div>
          </div>
          {counts.total === 0 ? <p id={pickOneId} className="consent-pick-one">{t('consent.pickOne')}</p> : null}
        </div>
        {included.length > 0 ? (
          <p className="consent-inclusions">
            {included.map((entry) => t('consent.inclusion', { scope: scopeNames([entry.scope]), names: scopeNames(entry.includes) })).join(' · ')}{' '}
            {t('consent.inclusionNote')}
          </p>
        ) : null}
        <p className="field-hint">{t('consent.note')}</p>
        {dialog}
      </section>
    </ConsentFrame>
  )
}

/** The page around the card: the product name and the language, nothing of the signed-in app around it. */
function ConsentFrame({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  return (
    <main className="page consent-page">
      <div className="consent-top">
        <span className="gate-brand">
          <span className="gate-brand-mark" aria-hidden="true">P</span>
          <span className="gate-brand-name">{t('app.name')}</span>
        </span>
        <LocaleToggle />
      </div>
      {children}
    </main>
  )
}

function ScopeGroup({
  title,
  summary,
  hint,
  members,
  selected,
  locked,
  open,
  onOpen,
  onChange,
  renderRow,
}: {
  title: string
  summary: string
  hint?: string
  members: ConsentScope[]
  selected: Set<string>
  locked: boolean
  open: boolean
  onOpen: () => void
  onChange: (next: Set<string>) => void
  renderRow: (scope: ConsentScope) => ReactNode
}) {
  const { t } = useI18n()
  const listId = useId()
  const summaryId = useId()
  const state = groupState(members, selected)
  const checked = members.filter((member) => selected.has(member.scope)).length
  return (
    <fieldset className="consent-group" data-state={state}>
      <legend className="visually-hidden">{title}</legend>
      <div className="consent-group-head">
        <label className="consent-group-label">
          <input
            type="checkbox"
            checked={state === 'all'}
            ref={(node) => {
              if (node) node.indeterminate = state === 'some'
            }}
            aria-describedby={summaryId}
            disabled={locked}
            onChange={() => onChange(toggleGroup(members, selected))}
          />
          <span className="consent-group-title">{title}</span>
        </label>
        <span className="badge badge-accent consent-count">
          {state === 'all' ? t('consent.group.all', { count: members.length }) : t('consent.group.some', { selected: checked, count: members.length })}
        </span>
        <button type="button" className="consent-details" aria-expanded={open} aria-controls={listId} disabled={locked} onClick={onOpen}>
          {t('consent.group.details', { count: members.length })}
          <span aria-hidden="true" className="consent-chevron" data-open={open || undefined} />
        </button>
      </div>
      <p id={summaryId} className="consent-group-summary">{summary}</p>
      {hint ? <p className="consent-group-hint">{hint}</p> : null}
      <ul id={listId} className="consent-rows" hidden={!open}>
        {members.map(renderRow)}
      </ul>
    </fieldset>
  )
}

/** Closes the window where the browser lets a page do that, and otherwise says to close it. */
function CloseWindow() {
  const { t } = useI18n()
  const [stuck, setStuck] = useState(false)
  return (
    <div className="consent-close">
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          window.close()
          window.setTimeout(() => {
            if (!window.closed) setStuck(true)
          }, 300)
        }}
      >
        {t('consent.closeWindow')}
      </Button>
      {stuck ? <p className="field-hint" role="status">{t('consent.closeYourself')}</p> : null}
    </div>
  )
}

