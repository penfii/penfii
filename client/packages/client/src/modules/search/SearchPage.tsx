import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigationType, useParams, useSearchParams } from 'react-router'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import type { DirectoryPerson, SearchResult, SearchTab } from '@penfii/contracts'
import { isApiError } from '@penfii/api-client'
import { Popover } from '../work/Popover'
import { useScrollMemory } from '../work/useScrollMemory'
import { kindLabel, resultMeta } from './resultMeta'
import { searchErrorMessage, searchRetryable } from './searchError'
import './search.css'
import { api } from '../../api'
import { Button, EmptyState } from '../../design/ui'
import { useIsMobile } from '../../design/useIsMobile'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { PersonRow, useStartDm } from '../../search/DirectoryResults'
import { favoriteTarget, resultHref, SEARCH_TABS } from './resultHref'
import { FavoriteButton } from '../personal/SavedButtons'
import { ArchivedChip } from '../spaces/ArchivedChip'
import { isArchivedChannel } from '../spaces/lifecycle'
import { queryLimit } from './searchLimit'
import { filterTokens, hasFreeText, hasToken, onlyFilters, replaceToken, setKey, toggleToken, valueOf, withoutFilters } from './searchQuery'
import { IntegrationMark } from '../people/AuthorCard'
import { lostRead } from '../../ui/QueryError'

const STATUS = ['NOT_STARTED', 'IN_PROGRESS', 'DONE', 'CANCELED'] as const
const STATUS_WORD: Record<(typeof STATUS)[number], string> = {
  NOT_STARTED: 'not-started',
  IN_PROGRESS: 'in-progress',
  DONE: 'done',
  CANCELED: 'canceled',
}

/** The real state of a ticket result (a custom state too), from the search answer; nothing for any other kind. */
function stateOf(result: SearchResult): { name: string; category: string } | null {
  if (result.kind !== 'ticket') return null
  const { statusName, statusCategory } = result.fields
  return typeof statusName === 'string' && statusName !== '' ? { name: statusName, category: typeof statusCategory === 'string' ? statusCategory : '' } : null
}

/** The board's state chip (its tokens and name, never colour alone) as a metadata line of the row: beside the title when wide, on the next line when narrow. */
function TicketState({ name, category }: { name: string; category: string }) {
  return (
    <span className="search-state">
      <span className={`state-chip state-${category.toLowerCase()}`}><span className={`state-dot state-${category.toLowerCase()}`} aria-hidden="true" />{name}</span>
    </span>
  )
}

function Snippet({ result }: { result: SearchResult }) {
  // A thing found by its title: a snippet that says no more than the heading above it is not drawn.
  const said = result.snippet.map((segment) => segment.text).join('').replace(/^[\s…]+|[\s…]+$/g, '')
  if (result.snippet.length === 0 || result.title.includes(said)) return null
  return (
    <p className="search-snippet">
      {result.snippet.map((segment, index) => (segment.hit ? <mark key={index}>{segment.text}</mark> : <span key={index}>{segment.text}</span>))}
    </p>
  )
}

/** The row each history entry's person opened, so Back puts the focus on it again (PFI-362). */
const opened = new Map<string, string>()

/**
 * Search across Messages, Tasks, Files, Spaces, Views and People. The chips edit the same text a
 * person can type. Results are what the server would let this person open, nothing more.
 */
export function SearchPage() {
  const { t, locale } = useI18n()
  const { workspaceId = '' } = useParams()
  const location = useLocation()
  const navigation = useNavigationType()
  const scroller = useScrollMemory(`search:${workspaceId}`)
  const list = useRef<HTMLUListElement>(null)
  const [params, setParams] = useSearchParams()
  const q = params.get('q') ?? ''
  const tab = (SEARCH_TABS.includes(params.get('tab') as SearchTab) ? params.get('tab') : 'all') as SearchTab
  const stateId = params.get('state') ?? ''
  // Archived Projects and channels, and what is in them, are left out unless asked for; the choice stays in the address.
  const includeArchived = params.get('archived') === '1'
  // What is typed in the field. Every chip, reset and kind change starts from it and writes the result to the address in
  // one step, so nothing typed is lost and no older query is ever replayed.
  const [text, setText] = useState(q)
  useEffect(() => setText(q), [q])
  const field = useRef<HTMLInputElement>(null)
  const isMobile = useIsMobile()
  const zone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
    } catch {
      return 'UTC'
    }
  }, [])
  // The address as it will be once the pending change lands: two changes in one moment (the field losing focus to a chip) add up.
  const live = useRef(params)
  live.current = params

  /** One change of the address. A change of what is asked for is a new history entry (Back restores the last search); finishing the field is not. */
  function update(next: Record<string, string | null>, replace = false) {
    const following = new URLSearchParams(live.current)
    for (const [key, value] of Object.entries(next)) {
      if (value === null || value === '') following.delete(key)
      else following.set(key, value)
    }
    if (following.toString() === live.current.toString()) return
    live.current = following
    setParams(following, { replace })
  }
  /** Writes the typed text and the change together, so the field and the address say the same. */
  function apply(nextText: string, rest: Record<string, string | null> = {}) {
    setText(nextText)
    update({ q: nextText, ...rest })
  }

  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const projectToken = valueOf(q, 'project')
  const shownProject = valueOf(text, 'project')
  const project = space.data?.projects.find((item) => item.ticketPrefix?.toLowerCase() === projectToken?.toLowerCase() || item.id === projectToken)
  const workflow = useQuery({ ...queries.projectWorkflow(project?.id ?? ''), enabled: Boolean(project?.id) })

  const limit = queryLimit(tab)
  // The box stops at the limit; an address, or a kind with a lower one, can still carry more.
  const tooLong = [...q.trim()].length > limit
  const ready = !tooLong && (q.trim() !== '' || stateId !== '')
  const search = useInfiniteQuery({
    queryKey: queryKeys.search(workspaceId, q, tab, stateId, zone, includeArchived ? 'archived' : 'live'),
    queryFn: ({ pageParam }) => api.search(workspaceId, { q, kind: tab, stateIds: stateId || undefined, cursor: pageParam, limit: 20, tz: zone, includeArchived: includeArchived || undefined }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: ready && workspaceId.length > 0,
    retry: false,
  })
  const results = search.data?.pages.flatMap((page) => page.results) ?? []
  const moreFailed = search.isFetchNextPageError
  const failed = lostRead(search) && !moreFailed
  const status = search.data?.pages[0]?.status
  const start = useStartDm(workspaceId)
  const error = search.error
  // Back to these results: the focus goes to the row that was opened, once it is on the page (the scroll is kept apart).
  const returned = useRef(false)
  useEffect(() => {
    if (returned.current || results.length === 0) return
    returned.current = true
    const key = navigation === 'POP' ? opened.get(location.key) : undefined
    if (key === undefined) return
    const row = [...(list.current?.querySelectorAll<HTMLElement>('[data-result]') ?? [])].find((item) => item.dataset.result === key)
    row?.querySelector<HTMLElement>('a, .directory-row')?.focus({ preventScroll: true })
  }, [results.length, navigation, location.key])
  const narrowed = filterTokens(q).length + (stateId ? 1 : 0) + (includeArchived ? 1 : 0)
  const typedFilters = filterTokens(text).length > 0
  const canReset = typedFilters || stateId !== '' || includeArchived

  /** What an archived place says beside a hit found only because archived places were asked for (a Project's, a channel's, or what is in one). */
  function archivedPlace(result: SearchResult): string | null {
    const projects = space.data?.projects ?? []
    const channels = space.data?.channels ?? []
    if (result.kind === 'space') {
      if (result.fields.spaceKind === 'PROJECT') return projects.find((item) => item.id === result.id)?.archivedAt ? t('life.search.archivedProject') : null
      if (result.fields.spaceKind === 'CHANNEL') {
        const channel = channels.find((item) => item.id === result.id)
        return channel && isArchivedChannel(channel, projects) ? t('life.search.archivedChannel') : null
      }
      return null
    }
    const projectId = typeof result.fields.projectId === 'string' ? result.fields.projectId : null
    if (projectId && projects.find((item) => item.id === projectId)?.archivedAt) return t('life.search.archivedProject')
    const conversationId = typeof result.fields.conversationId === 'string' ? result.fields.conversationId : null
    const channel = conversationId ? channels.find((item) => item.conversationId === conversationId) : undefined
    return channel && isArchivedChannel(channel, projects) ? t('life.search.archivedChannel') : null
  }

  /** Filters off: the filter words, the Project state and the archived choice go; the words and the kind stay. */
  function resetFilters() {
    apply(withoutFilters(text), { state: null, archived: null })
  }
  /** The words off: the filters, the Project state, the archived choice and the kind stay. */
  function clearText() {
    apply(onlyFilters(text))
  }
  /** Back to every kind, with everything else as it is. */
  function searchEverywhere() {
    update({ q: text, tab: 'all' })
  }
  /** Puts the cursor on the filter the server did not understand, with the rest of the text kept. */
  function editFilter(token: string) {
    const at = token ? text.indexOf(token) : -1
    field.current?.focus()
    if (at >= 0) field.current?.setSelectionRange(at, at + token.length)
  }

  // What narrows the search, said back when nothing was found: the typed filters, the project state and the kind tab.
  const stateName = workflow.data?.states.find((item) => item.id === stateId)?.name
  const conditions = [
    ...filterTokens(q),
    ...(stateId ? [t('search2.cond.state', { state: stateName ?? stateId })] : []),
    ...(tab !== 'all' ? [t('search2.cond.tab', { tab: t(`search2.tab.${tab}`) })] : []),
  ]
  const retryable = searchRetryable(error)
  const badToken = isApiError(error) && error.status === 400 && error.code !== 'invalid_cursor' ? ((error.details as { token?: string } | undefined)?.token ?? '') : ''
  const candidates = isApiError(error) && error.code === 'ambiguous_filter'
    ? ((error.details as { token?: string; candidates?: Array<{ id: string; name: string }> } | undefined) ?? {})
    : null

  // Channels may share a name across places: each choice says whether it is private and which Project's it is.
  const candidateLabel = (candidate: { id: string; name: string }) => {
    const channel = space.data?.channels.find((item) => item.id === candidate.id)
    if (!channel) return candidate.name
    const home = space.data?.projects.find((item) => item.id === channel.projectId)?.name
    return `${channel.visibility === 'PRIVATE' ? '🔒 ' : '# '}${candidate.name}${home ? ` · ${home}` : ''}`
  }

  const count = results.length > 0 ? t(search.hasNextPage ? 'search2.countMore' : 'search2.count', { count: results.length }) : ''
  const filters = (
    <>
          <label>
            {t('search2.chip.status')}{' '}
            <select value={valueOf(text, 'status') ?? ''} onChange={(event) => apply(setKey(text, 'status', event.target.value || null))}>
              <option value="">—</option>
              {STATUS.map((id) => <option key={id} value={STATUS_WORD[id]}>{t(`search2.status.${id}`)}</option>)}
            </select>
          </label>
          <label>
            {t('search2.chip.project')}{' '}
            <select
              value={shownProject ? (space.data?.projects.find((item) => item.ticketPrefix?.toLowerCase() === shownProject.toLowerCase() || item.id === shownProject)?.ticketPrefix ?? '') : ''}
              onChange={(event) => apply(setKey(text, 'project', event.target.value || null), { state: null })}
            >
              <option value="">—</option>
              {(space.data?.projects ?? []).filter((item) => includeArchived || !item.archivedAt).map((item) => <option key={item.id} value={item.ticketPrefix ?? item.id}>{item.name}</option>)}
            </select>
          </label>
          {project && workflow.data ? (
            <label>
              {t('search2.state.label', { project: project.name })}{' '}
              <select value={stateId} onChange={(event) => update({ q: text, state: event.target.value || null })}>
                <option value="">{t('search2.state.any')}</option>
                {workflow.data.states.map((state) => <option key={state.id} value={state.id}>{state.name}</option>)}
              </select>
            </label>
          ) : null}
          {[
            ['assignee:me', 'search2.chip.assigneeMe'],
            ['from:me', 'search2.chip.fromMe'],
            ['has:file', 'search2.chip.hasFile'],
            ['mentions:me', 'search2.chip.mentionsMe'],
          ].map(([token, label]) => (
            <button key={token} type="button" className={hasToken(text, token) ? 'chip active' : 'chip'} aria-pressed={hasToken(text, token)} onClick={() => apply(toggleToken(text, token))}>
              {t(label as 'search2.chip.assigneeMe')}
            </button>
          ))}
          <label className="filter-choice">
            <input type="checkbox" checked={includeArchived} onChange={(event) => update({ q: text, archived: event.target.checked ? '1' : null })} />
            <span>{t('life.search.includeArchived')}</span>
          </label>
          {/* Two different things: the filters go and the words stay, or the words go and the filters stay. */}
          {canReset ? <Button type="button" variant="secondary" onClick={resetFilters}>{t('search2.resetFilters')}</Button> : null}
          {hasFreeText(text) ? <Button type="button" variant="secondary" onClick={clearText}>{t('search2.clearText')}</Button> : null}
    </>
  )

  return (
    <div className="page-scroll search-page" ref={scroller}>
      {/* On a phone the bar above names the screen, and results come first. */}
      {isMobile && ready ? null : (
        <header className="page-intro">
          <h1>{t('nav.search')}</h1>
          <p>{t('search2.prompt')}</p>
        </header>
      )}
      <form
        className="search-form"
        onSubmit={(event) => {
          event.preventDefault()
          update({ q: text })
        }}
      >
        <input
          ref={field}
          // Not over results: a person who comes back, or follows a link, is not put into the box (PFI-362).
          autoFocus={q === '' && stateId === ''}
          value={text}
          maxLength={limit}
          placeholder={t('search2.placeholder')}
          aria-label={t('search2.placeholder')}
          onChange={(event) => setText(event.target.value)}
          onBlur={() => update({ q: text }, true)}
        />
        <Button type="submit">{t('nav.search')}</Button>
      </form>
      {isMobile ? (
        <div className="chip-row search-bar-phone">
          <label>
            <span className="visually-hidden">{t('search2.scope')}</span>
            <select value={tab} onChange={(event) => update({ q: text, tab: event.target.value })}>
              {SEARCH_TABS.map((id) => <option key={id} value={id}>{t(`search2.tab.${id}`)}</option>)}
            </select>
          </label>
          <Popover label={t('search2.chips')} badge={narrowed > 0 ? <span className="pop-count">{narrowed}</span> : null}>
            {() => <div className="chip-row search-filters" role="group" aria-label={t('search2.chips')}>{filters}</div>}
          </Popover>
          {count ? <p className="hint search-count">{count}</p> : null}
        </div>
      ) : (
        <>
          <div className="chip-row" role="group" aria-label={t('search2.chips')}>{filters}</div>
          {count ? <p className="hint search-count">{t(`search2.tab.${tab}`)} · {count}</p> : null}
        </>
      )}
      {/after:|before:/.test(text) ? <p className="hint">{t('search2.dates', { zone })}</p> : null}
      {tooLong ? <p className="form-error" role="alert">{t('search2.error.query_too_long')}</p> : null}
      {!ready && !tooLong ? <EmptyState title={t('nav.search')} body={t('search2.prompt')} /> : null}
      {search.isFetching && results.length === 0 ? <p className="hint" role="status">{t('search2.loading')}</p> : null}
      {failed ? (
        <div className="board-error" role="alert">
          <p>{searchErrorMessage(t, error)}</p>
          {candidates?.candidates ? (
            <ul>
              {candidates.candidates.map((candidate) => (
                <li key={candidate.id}>
                  <Button type="button" variant="secondary" onClick={() => update({ q: replaceToken(q, candidates.token ?? '', `${(candidates.token ?? '').split(':')[0]}:${candidate.id}`) })}>
                    {candidateLabel(candidate)}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {/* A wrong filter is edited in place, the text kept; anything else (the network, the server, the index) is tried again. */}
          {badToken ? <Button type="button" variant="secondary" onClick={() => editFilter(badToken)}>{t('search2.editFilter')}</Button> : null}
          {retryable ? <Button type="button" variant="secondary" onClick={() => { field.current?.focus(); void search.refetch() }}>{t('search2.retry')}</Button> : null}
          {retryable && canReset ? <Button type="button" variant="secondary" onClick={resetFilters}>{t('search2.resetFilters')}</Button> : null}
        </div>
      ) : null}
      {moreFailed ? (
        <div className="board-error" role="alert">
          <p><strong>{t('search2.moreError')}</strong> {t('search2.moreErrorBody')}</p>
          <Button type="button" variant="secondary" disabled={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>{t('search2.retry')}</Button>
        </div>
      ) : null}
      {status && status.unavailableKinds.length > 0 ? (
        <p className="board-note" role="status">{t('search2.indexing', { kinds: status.unavailableKinds.map((k) => t(`search2.kind.${k as 'message'}`)).join(', ') })}</p>
      ) : null}
      {status?.stale ? <p className="board-note" role="status">{t('search2.stale')}</p> : null}
      {projectToken ? <p className="hint search-scope" role="note">{t('search2.projectScope')}</p> : null}
      {/* A page can be empty after what may not be shown is left out, with more behind it: then only "More" is offered. */}
      {search.isSuccess && results.length === 0 && !search.hasNextPage ? (
        <div className="search-empty">
          <EmptyState title={t('search2.empty')} body={t('search2.emptyBody')} />
          {conditions.length > 0 ? (
            <div className="search-conditions" role="group" aria-label={t('search2.cond.title')}>
              <span className="hint">{t('search2.cond.title')}</span>
              {conditions.map((condition) => <span key={condition} className="chip active">{condition}</span>)}
            </div>
          ) : null}
          <div className="search-empty-actions">
            {projectToken ? <Button type="button" variant="secondary" onClick={() => apply(setKey(text, 'project', null), { state: null })}>{t('search2.clearProject')}</Button> : null}
            {canReset ? <Button type="button" variant="secondary" onClick={resetFilters}>{t('search2.resetFilters')}</Button> : null}
            {tab !== 'all' ? <Button type="button" variant="secondary" onClick={searchEverywhere}>{t('search2.searchAll')}</Button> : null}
          </div>
        </div>
      ) : null}
      <ul className="result-list search-results" ref={list}>
        {results.map((result) => {
          if (result.kind === 'person') {
            const person = result.fields.person as DirectoryPerson | undefined
            if (!person) return null
            return (
              <li key={`person:${result.id}`} data-result={`person:${result.id}`}>
                <PersonRow person={person} selected={false} selectable={false} onToggle={() => undefined} onOpen={() => { opened.set(location.key, `person:${result.id}`); void start.open([person.id]) }} />
              </li>
            )
          }
          const href = resultHref(workspaceId, result)
          const state = stateOf(result)
          const meta = resultMeta(result, { t, locale }, space.data?.projects ?? [])
          const main = (
            <>
              <small className="where-chip">{kindLabel(t, result)}</small> <strong>{result.title}</strong>
              {result.kind === 'message' && result.fields.authorKind === 'INTEGRATION' ? <> <IntegrationMark /></> : null}
              {(archivedPlace(result) ?? result.archived) ? <ArchivedChip className="life-tag" label={archivedPlace(result) ?? undefined} /> : null}
            </>
          )
          // Where, who and when: the second line of the row.
          const where = meta.length > 0 ? <small className="hint search-meta">{meta.join(' · ')}</small> : null
          // A ticket's row: the name and place on the left, the state as its own metadata on the right (wide) or on the next line (narrow).
          const body = state ? (
            <>
              <span className="search-main">{main}</span>
              <TicketState {...state} />
              {where}
              {typeof result.fields.matchedKey === 'string' ? <small className="hint search-previous-key">{t('search2.previousKey', { key: result.fields.matchedKey })}</small> : null}
              <Snippet result={result} />
            </>
          ) : (
            <>
              {main}
              {where}
              <Snippet result={result} />
            </>
          )
          const star = favoriteTarget(result, (id) => space.data?.projects.some((project) => project.id === id && project.participating !== false) ?? false)
          return (
            <li key={`${result.kind}:${result.id}`} data-result={`${result.kind}:${result.id}`} className="result-hit search-hit">
              {/* A real link: a plain click or Enter moves within the app; Ctrl/Cmd, Shift, the middle button and the context menu are the browser's. */}
              {href ? <Link to={href} className={state ? 'saved-open search-ticket' : 'saved-open'} onClick={() => opened.set(location.key, `${result.kind}:${result.id}`)}>{body}</Link> : body}
              {/* Beside the link: starring a result does not open it. */}
              {star ? <FavoriteButton workspaceId={workspaceId} kind={star.kind} targetId={star.targetId} label={result.title} className="icon-button search-favorite" /> : null}
            </li>
          )
        })}
      </ul>
      {search.hasNextPage ? (
        <Button type="button" variant="secondary" disabled={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>{t('search2.more')}</Button>
      ) : null}
    </div>
  )
}
