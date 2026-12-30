import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { formatStamp } from '../../format'
import { CatalogPart, useI18n } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { isKnownScope, KNOWN_SCOPES } from '../../pages/consentModel'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { useClipboardCopy } from '../../ui/clipboard'
import { useConfirm } from '../../design/ui'
import { ChevronRightIcon } from '../../design/icons'
import { QueryError } from '../../ui/QueryError'
import { McpPolicyNotices } from './McpPolicyNotices'
import { useReauth } from './reauth'
import { noAnswer } from '../../ui/lostAnswer'
import './connectedApps.css'

/** How long the copy button says that it copied. */
const COPIED_MS = 2000

/** Account → connected apps (MCP clients), and how to connect one. */
export function ConnectedApps() {
  // What a permission is called is what the consent page calls it.
  return <CatalogPart name="consent"><ConnectedAppsBody /></CatalogPart>
}

function ConnectedAppsBody() {
  const { t } = useI18n()
  const info = useQuery({ ...queries.serverInfo(), retry: false })
  const enabled = Array.isArray(info.data?.features) && info.data.features.includes('mcp')
  if (enabled) {
    return (
      <>
        <Grants />
        {info.data?.mcpUrl ? <HowToConnect url={info.data.mcpUrl} /> : null}
      </>
    )
  }
  return (
    <section className="card settings-card">
      <h2>{t('apps.title')}</h2>
      {info.isError ? <QueryError query={info} compact /> : null}
      {info.isPending ? <p className="field-hint">{t('loading')}</p> : null}
      {info.isSuccess ? <p>{t('apps.off')}</p> : null}
    </section>
  )
}

function Grants() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const grants = useQuery(queries.oauthGrants())
  const { run, dialog } = useReauth()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const [error, setError] = useState<string | null>(null)
  const items = grants.data ?? []
  // After a row is gone the focus goes to the one that took its place, or to the heading.
  const list = useRef<HTMLUListElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const focusRow = useRef<{ index: number; before: number } | null>(null)
  useEffect(() => {
    const wanted = focusRow.current
    if (!wanted || items.length >= wanted.before) return
    focusRow.current = null
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[data-disconnect]') ?? []
    const next = buttons[Math.min(wanted.index, buttons.length - 1)]
    if (next) next.focus()
    else heading.current?.focus()
  }, [items.length])

  async function act(action: () => Promise<void>, index: number) {
    setError(null)
    try {
      await run(action)
      focusRow.current = { index, before: items.length }
      await queryClient.invalidateQueries({ queryKey: queryKeys.oauthGrants })
    } catch (caught) {
      setError(t(noAnswer(caught) ? 'lost.done' : 'error.generic'))
    }
  }

  async function disconnect(app: string, id: string, index: number) {
    if (!(await confirm({ title: t('apps.disconnectTitle', { app }), body: t('apps.disconnectBody'), confirmLabel: t('apps.disconnect') }))) return
    await act(() => api.revokeOAuthGrant(id), index)
  }

  async function disconnectAll() {
    const apps = items.map((grant) => grant.clientName).join(', ')
    if (!(await confirm({ title: t('apps.disconnectAllTitle'), body: t('apps.disconnectAllBody', { apps }), confirmLabel: t('apps.disconnectAll') }))) return
    await act(() => api.revokeAllOAuthGrants(), 0)
  }

  return (
    <section className="card settings-card">
      <h2 ref={heading} tabIndex={-1}>{t('apps.title')}</h2>
      <p className="field-hint">{t('apps.lead')}</p>
      <McpPolicyNotices />
      {dialog}
      {confirmDialog}
      {error ? <p className="form-error">{error}</p> : null}
      {grants.isError ? <QueryError query={grants} compact /> : null}
      {grants.isPending ? <p className="field-hint">{t('loading')}</p> : null}
      {grants.isSuccess && items.length === 0 ? <p>{t('apps.none')}</p> : null}
      <ul className="plain-list connected-apps" ref={list}>
        {items.map((grant, index) => (
          <GrantRow key={grant.id} name={grant.clientName} lastUsedAt={grant.lastUsedAt} scopes={grant.scopes} onDisconnect={() => void disconnect(grant.clientName, grant.id, index)} />
        ))}
      </ul>
      {items.length > 1 ? (
        <button type="button" className="secondary connected-apps-all" onClick={() => void disconnectAll()}>{t('apps.disconnectAll')}</button>
      ) : null}
    </section>
  )
}

type Group = { key: 'reading' | 'changes' | 'risky'; title: MessageKey; scopes: string[] }

/** The consent page's three kinds, told from the scope's name; a scope this version does not know keeps its name. */
function groupsOf(scopes: readonly string[]): Group[] {
  const rank = (scope: string) => (isKnownScope(scope) ? KNOWN_SCOPES.indexOf(scope) : KNOWN_SCOPES.length)
  const sorted = [...scopes].sort((a, b) => rank(a) - rank(b))
  const risky = (scope: string) => scope.endsWith(':manage') || scope.endsWith(':delete')
  const changes = (scope: string) => scope.endsWith(':write')
  const all: Group[] = [
    { key: 'reading', title: 'consent.group.reading', scopes: sorted.filter((scope) => !risky(scope) && !changes(scope)) },
    { key: 'changes', title: 'consent.group.changes', scopes: sorted.filter(changes) },
    { key: 'risky', title: 'apps.risky', scopes: sorted.filter(risky) },
  ]
  return all.filter((group) => group.scopes.length > 0)
}

function GrantRow({ name, lastUsedAt, scopes, onDisconnect }: { name: string; lastUsedAt: string | null; scopes: readonly string[]; onDisconnect: () => void }) {
  const { t, locale } = useI18n()
  const [open, setOpen] = useState(false)
  const groups = groupsOf(scopes)
  const full = (scope: string) => (isKnownScope(scope) ? t(`consent.scope.${scope}` as MessageKey) : scope)
  // The two high-risk scopes have no short form: their sentence is short already.
  const short = (scope: string) => (isKnownScope(scope) && scope !== 'project:manage' && scope !== 'doc:delete' ? t(`consent.short.${scope}` as MessageKey) : full(scope))
  const summary = (group: Group) => {
    const items = group.scopes.map(short).join(t('consent.listJoin'))
    const text = group.key === 'reading' ? t('consent.group.readingSummary', { items }) : items
    // The short forms are written to stand inside a sentence; here the line begins one.
    return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1)
  }
  return (
    <li className="connected-app">
      <div className="connected-app-head">
        <div>
          <strong>{name}</strong>
          <p className="field-hint">
            {lastUsedAt ? t('apps.lastUsed', { at: formatStamp(lastUsedAt, locale) }) : t('apps.neverUsed')}
          </p>
        </div>
        <button type="button" className="secondary" data-disconnect onClick={onDisconnect}>{t('apps.disconnect')}</button>
      </div>
      <dl className={open ? 'connected-app-scopes is-open' : 'connected-app-scopes'}>
        {groups.map((group) => (
          <div key={group.key} data-group={group.key}>
            <dt>{t(group.title)}</dt>
            <dd>{open ? <ul>{group.scopes.map((scope) => <li key={scope}>{full(scope)}</li>)}</ul> : summary(group)}</dd>
          </div>
        ))}
      </dl>
      <button type="button" className="link-button connected-app-more" aria-expanded={open} onClick={() => setOpen((shown) => !shown)}>
        {open ? t('apps.hideDetails') : t('consent.group.details', { count: scopes.length })}
        <ChevronRightIcon />
      </button>
    </li>
  )
}

function HowToConnect({ url }: { url: string }) {
  const { t, locale } = useI18n()
  const [core, setCore] = useState(false)
  const [copied, setCopied] = useState(false)
  const { copy, fallback } = useClipboardCopy()
  const address = core ? `${url}?toolsets=core` : url
  const guide = locale === 'ko-KR'
    ? 'https://github.com/penfii/penfii/blob/main/docs/user-guide.ko.md#ai-앱-연결'
    : 'https://github.com/penfii/penfii/blob/main/docs/user-guide.md#connecting-an-ai-app'
  useEffect(() => {
    if (!copied) return undefined
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS)
    return () => window.clearTimeout(timer)
  }, [copied])
  const choose = (next: boolean) => {
    setCore(next)
    setCopied(false)
  }
  return (
    <section className="card settings-card connect-how">
      <div className="connected-app-head">
        <h2>{t('apps.howTitle')}</h2>
        <a href={guide} target="_blank" rel="noreferrer">{t('apps.guide')}</a>
      </div>
      <p className="field-hint">{t('apps.howLead')}</p>
      <fieldset className="connect-tools">
        <legend className="visually-hidden">{t('apps.tools')}</legend>
        {([false, true] as const).map((value) => (
          <label key={String(value)}>
            <input type="radio" name="connect-tools" checked={core === value} onChange={() => choose(value)} />
            <span>
              <strong>{t(value ? 'apps.core' : 'apps.all')}</strong>
              <span className="field-hint">{t(value ? 'apps.coreHint' : 'apps.allHint')}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div className="connect-address">
        <input readOnly aria-label={t('apps.address')} value={address} onFocus={(event) => event.target.select()} />
        <button type="button" className="secondary" onClick={() => void copy(address).then(setCopied)}>{copied ? t('apps.copied') : t('apps.copy')}</button>
      </div>
      <span className="visually-hidden" role="status">{copied ? t('apps.copied') : ''}</span>
      {fallback}
    </section>
  )
}
