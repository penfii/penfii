import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DirectoryPerson } from '@penfii/contracts'
import { useLocation, useNavigate } from 'react-router'
import { useQueries, useQuery, useQueryClient, type UseQueryOptions } from '@tanstack/react-query'
import { Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { resultHref } from '../search/resultHref'
import { paletteRow } from '../search/resultMeta'
import { searchErrorMessage, searchRetryable } from '../search/searchError'
import { useStartDm } from '../../search/DirectoryResults'
import { notify } from '../../design/notices'
import { PaletteKindIcon } from './PaletteKindIcon'
import './palette.css'
import { queries } from '../../data/queries'
import { isImeKey } from '../../ui/ime'
import { useShortcutHelp } from '../help/ShortcutHelp'
import { visitHref } from '../recent/recentModel'
import { ticketIdFromPanel, CREATE_PANEL } from '../work/panelParam'
import { useOpenSettings } from '../../shell/settings/useOpenSettings'
import { paletteExtensions } from './paletteExtensions'
import { isPaletteChord, OPEN_PALETTE_EVENT } from './paletteTrigger'

type Entry = { id: string; label: string; hint?: string; /** A search hit: its kind's mark, the hint on a line of its own. */ kind?: string; /** Stays open: the entry opens a step of the palette itself. */ stay?: boolean; go: () => void }
type Group = { id: string; title?: string; note?: string; entries: Entry[] }

/** How long a search may run before its place shows a skeleton (a quick answer never flashes one). */
const SKELETON_MS = 300
/** Recent visits on the first screen. */
const RECENT_SHOWN = 5

/**
 * Quick jump (Ctrl/⌘+K, the rail's button, the phone home shortcut): one box for the next step, without leaving the work
 * in hand. First screen: commands for the open Ticket, quick actions, places, recent visits. Typing shows the commands
 * whose name fits first and the search results below. A command opens the screen or dialog the app already has for it
 * (it asks for what that one asks for and the server decides again); a command the person may not use is not listed.
 */
export function CommandPalette({ workspaceId, startOpen = false }: { workspaceId: string; /** The chord or button that asked for the palette came before it was loaded: it opens at once. */ startOpen?: boolean }) {
  const { t, locale } = useI18n()
  const navigate = useNavigate()
  const location = useLocation()
  const openSettings = useOpenSettings(workspaceId)
  const shortcutHelp = useShortcutHelp()
  const dm = useStartDm(workspaceId)
  // The entries are kept between drawings: they call what knows who is signed in and which conversations exist by now.
  const openDm = useRef(dm.open)
  openDm.current = dm.open
  useEffect(() => {
    if (dm.error) notify({ message: t(dm.error) })
  }, [dm.error, t])
  const [open, setOpen] = useState(startOpen)
  const [step, setStep] = useState<'root' | 'project'>('root')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (isPaletteChord(event)) {
        event.preventDefault()
        setOpen((value) => !value)
      }
    }
    const show = () => setOpen(true)
    document.addEventListener('keydown', onKey)
    window.addEventListener(OPEN_PALETTE_EVENT, show)
    return () => {
      document.removeEventListener('keydown', onKey)
      window.removeEventListener(OPEN_PALETTE_EVENT, show)
    }
  }, [])
  useEffect(() => {
    if (open) {
      setQuery('')
      setActive(0)
      setStep('root')
      window.setTimeout(() => input.current?.focus(), 0)
    }
  }, [open])

  const trimmed = query.trim()
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(trimmed), 250)
    return () => window.clearTimeout(timer)
  }, [trimmed])
  const searching = open && step === 'root' && debounced.length > 0
  const remote = useQuery({ ...queries.palette(workspaceId, debounced), enabled: searching })
  const waiting = searching && (remote.isFetching || trimmed !== debounced) && !remote.isError
  const [skeleton, setSkeleton] = useState(false)
  useEffect(() => {
    if (!waiting) { setSkeleton(false); return }
    const timer = window.setTimeout(() => setSkeleton(true), SKELETON_MS)
    return () => window.clearTimeout(timer)
  }, [waiting])

  const space = useQuery({ ...queries.space(workspaceId), enabled: open })
  const recent = useQuery({ ...queries.recentVisits(workspaceId, null, RECENT_SHOWN), enabled: open && trimmed === '' && step === 'root' })
  const recording = useQuery({ ...queries.recentVisitSettings(workspaceId), enabled: open && trimmed === '' && step === 'root' })
  const panelTicket = ticketIdFromPanel(new URLSearchParams(location.search).get('panel'))
  const ticket = useQuery({ ...queries.ticket(panelTicket ?? ''), enabled: open && Boolean(panelTicket) })
  const inProject = /\/projects\/([0-9a-f-]{36})/i.exec(location.pathname)?.[1] ?? null

  const base = `/w/${workspaceId}`
  const projects = space.data?.projects ?? []
  // Where a new Ticket can go: Projects the person takes part in and may edit, not archived (a viewer has none, so no command).
  const writable = projects.filter((project) => project.participating !== false && project.canEdit === true && !project.archivedAt)
  // What the extensions read while the palette is open (the Ticket templates of the Project): ordinary queries in the shared cache.
  const queryClient = useQueryClient()
  const loaded = useQueries({
    queries: open ? paletteExtensions.queries({ workspaceId, projectId: inProject, writableProjectIds: writable.map((project) => project.id) }) as UseQueryOptions[] : [],
    combine: (results) => results.reduce((sum, result) => sum + result.dataUpdatedAt, 0),
  })
  const ticketProject = projects.find((project) => project.id === ticket.data?.projectId)
  const ticketCommands = ticket.isSuccess && !ticket.data.archivedAt && ticketProject?.canEdit === true && !ticketProject.archivedAt && ticketProject.participating !== false

  function focusInPanel(selector: string) {
    // After the palette has closed and given the focus back, the control of the open Ticket takes it.
    window.setTimeout(() => {
      const control = document.querySelector<HTMLElement>(selector)
      control?.focus()
      control?.click()
    }, 60)
  }
  function newTicketIn(projectId: string) {
    if (new URLSearchParams(location.search).get('panel') === CREATE_PANEL) {
      // A create form is already open (it may hold what was typed): go to it instead of opening another.
      window.setTimeout(() => document.querySelector<HTMLElement>('.detail-panel input, .detail-panel textarea')?.focus(), 60)
      return
    }
    void navigate(`${base}/projects/${projectId}/work?panel=${CREATE_PANEL}&newProject=${projectId}`)
  }

  const groups = useMemo<Group[]>(() => {
    const needle = trimmed.toLowerCase()
    const fits = (entry: Entry) => needle === '' || entry.label.toLowerCase().includes(needle)
    const out: Group[] = []
    if (step === 'project') {
      const choices = writable
        .filter((project) => needle === '' || project.name.toLowerCase().includes(needle) || (project.ticketPrefix ?? '').toLowerCase().includes(needle))
        .map<Entry>((project) => ({ id: `project:${project.id}`, label: project.name, hint: project.ticketPrefix, go: () => newTicketIn(project.id) }))
      return [{ id: 'pick', title: t('palette.pickProject'), entries: choices }]
    }
    const current: Entry[] = ticketCommands && ticket.data ? [
      { id: 'ticket-status', label: t('palette.ticket.status'), go: () => focusInPanel('.detail-panel .state-trigger') },
      { id: 'ticket-assignee', label: t('palette.ticket.assignee'), go: () => focusInPanel(`.detail-panel [aria-label="${t('work.field.assignee')}"]`) },
    ] : []
    const quick: Entry[] = []
    if (writable.length > 0) {
      const here = inProject ? writable.find((project) => project.id === inProject) : undefined
      quick.push(here
        ? { id: 'new-ticket', label: t('palette.newTicket'), go: () => newTicketIn(here.id) }
        : writable.length === 1
          ? { id: 'new-ticket', label: t('palette.newTicket'), go: () => newTicketIn(writable[0].id) }
          : { id: 'new-ticket', label: t('palette.newTicket'), stay: true, go: () => { setStep('project'); setQuery(''); setActive(0) } })
    }
    const docProject = inProject ? projects.find((project) => project.id === inProject) : undefined
    if (!docProject || (docProject.canEdit === true && !docProject.archivedAt)) {
      quick.push({ id: 'new-doc', label: t('palette.newDoc'), go: () => void navigate(`${base}${docProject ? `/projects/${docProject.id}/docs` : '/docs'}?draft=1`) })
    }
    quick.push({ id: 'settings', label: t('palette.openSettings'), go: () => openSettings('') })
    if (shortcutHelp) quick.push({ id: 'shortcuts', label: t('palette.shortcuts'), go: () => shortcutHelp() })
    // Commands other areas add (a template action of the Ticket templates): permission and context are theirs to judge.
    for (const extension of paletteExtensions.all()) {
      for (const command of extension({ workspaceId, projectId: inProject, navigate: (to) => void navigate(to), writableProjectIds: writable.map((project) => project.id), search: location.search, t, cached: (queryKey) => queryClient.getQueryData(queryKey) })) {
        quick.push({ id: `ext:${command.id}`, label: command.label, hint: command.hint, go: command.run })
      }
    }
    const places: Entry[] = [
      { id: 'inbox', label: t('palette.inbox'), go: () => void navigate(`${base}/inbox`) },
      { id: 'mywork', label: t('palette.myWork'), go: () => void navigate(`${base}/my-work`) },
      { id: 'saved', label: t('palette.saved'), go: () => void navigate(`${base}/saved`) },
      { id: 'drafts', label: t('palette.drafts'), go: () => void navigate(`${base}/drafts`) },
    ]
    if (current.length > 0) out.push({ id: 'current', title: t('palette.group.ticket', { key: ticket.data?.key ?? '' }), entries: current.filter(fits) })
    out.push({ id: 'quick', title: t('palette.group.quick'), entries: quick.filter(fits) })
    out.push({ id: 'places', title: t('palette.group.go'), entries: places.filter(fits) })
    if (needle === '') {
      const items = recent.data?.items ?? []
      const entries: Entry[] = items.flatMap((visit) => {
        const href = visitHref(workspaceId, visit)
        return href ? [{ id: `recent:${visit.kind}:${visit.targetId}`, label: visit.conversationKind === 'CHANNEL' ? `# ${visit.title}` : visit.title || t('dm.short'), hint: visit.archived ? t('recent.archived') : (visit.projectName ?? undefined), go: () => void navigate(href) }] : []
      })
      if (entries.length > 0) entries.push({ id: 'recent-all', label: t('palette.recent.all'), go: () => void navigate(`${base}/recent`) })
      out.push({ id: 'recent', title: t('palette.group.recent'), note: recording.data?.enabled === false ? t('recent.pausedShort') : undefined, entries })
    } else {
      const found: Entry[] = (remote.data?.results ?? []).flatMap((result) => {
        const href = resultHref(workspaceId, result)
        const person = result.kind === 'person' ? (result.fields.person as DirectoryPerson | undefined) : undefined
        // A person opens the conversation with them, as on the Search screen.
        const go = person ? () => void openDm.current([person.id]) : href ? () => void navigate(href) : null
        return go ? [{ id: `${result.kind}:${result.id}`, ...paletteRow(result, { t, locale }, projects), kind: result.kind, go }] : []
      })
      out.push({ id: 'results', title: t('palette.group.results'), entries: found })
      out.push({ id: 'all', entries: [{ id: 'search', label: t('palette.search', { query: trimmed }), go: () => void navigate(`${base}/search?q=${encodeURIComponent(trimmed)}`) }] })
    }
    return out.filter((group) => group.entries.length > 0 || group.id === 'results' || group.id === 'recent')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- newTicketIn and focusInPanel only read what is listed
  }, [workspaceId, trimmed, step, locale, remote.data, recent.data, recording.data, ticket.data, ticketCommands, writable.length, projects, inProject, location.search, loaded, queryClient, navigate, openSettings, shortcutHelp, t])

  const entries = groups.flatMap((group) => group.entries).map((entry) => ({
    ...entry,
    go: () => {
      entry.go()
      if (!entry.stay) setOpen(false)
    },
  }))
  const activeEntry = entries[Math.min(active, Math.max(entries.length - 1, 0))]

  function results(group: Group): ReactNode {
    if (group.id !== 'results') return null
    if (remote.isError) {
      // Trying again helps with the network or the server; what was typed wrong gets the Search screen's reason (PFI-362).
      if (searchRetryable(remote.error)) return <li role="presentation" className="hint palette-state">{t('palette.searchError')} <button type="button" className="link-button" onClick={() => void remote.refetch()}>{t('palette.retry')}</button></li>
      return <li role="presentation" className="palette-state palette-error"><span role="alert">{searchErrorMessage(t, remote.error)}</span></li>
    }
    if (skeleton && group.entries.length === 0) return <li role="presentation" className="palette-skeleton" aria-hidden="true"><span /><span /></li>
    // An empty page with more behind it is not "nothing found": the whole search below has the rest.
    if (!waiting && remote.isSuccess && group.entries.length === 0 && !remote.data.nextCursor) return <li role="presentation" className="hint palette-state">{t('palette.noResults')}</li>
    return null
  }

  return (
    <Dialog open={open} title={t('palette.title')} onClose={() => setOpen(false)} presentation="full" closeOnOutsideClick>
      <div className="palette">
        <input
          ref={input}
          value={query}
          role="combobox"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-activedescendant={activeEntry ? `palette-${activeEntry.id}` : undefined}
          placeholder={step === 'project' ? t('palette.pickProject') : t('palette.placeholder')}
          aria-label={step === 'project' ? t('palette.pickProject') : t('palette.placeholder')}
          onChange={(event) => { setQuery(event.target.value); setActive(0) }}
          onKeyDown={(event) => {
            // Enter that picks a candidate of an input method is not a choice in the list.
            if (isImeKey(event)) return
            if (event.key === 'ArrowDown') { event.preventDefault(); setActive((value) => Math.min(entries.length - 1, value + 1)) }
            if (event.key === 'ArrowUp') { event.preventDefault(); setActive((value) => Math.max(0, value - 1)) }
            if (event.key === 'Enter') { event.preventDefault(); activeEntry?.go() }
            // A step of its own goes back to the first screen first; Esc on the first screen closes.
            if (step === 'project' && (event.key === 'Escape' || (event.key === 'Backspace' && query === ''))) {
              event.preventDefault()
              event.stopPropagation()
              setStep('root')
              setActive(0)
            }
          }}
        />
        <ul className="palette-list" id="palette-list" role="listbox">
          {groups.map((group) => (
            <li key={group.id} role="presentation" className="palette-group">
              {group.title ? <div className="palette-group-title" role="presentation">{group.title}{group.note ? <small className="hint"> · {group.note}</small> : null}</div> : null}
              <ul role="presentation">
                {group.entries.map((entry) => {
                  const index = entries.findIndex((item) => item.id === entry.id)
                  return (
                    <li key={entry.id} id={`palette-${entry.id}`} role="option" aria-selected={index === active}>
                      <button type="button" tabIndex={-1} className={entry.kind ? 'palette-hit' : undefined} aria-selected={index === active} onMouseEnter={() => setActive(index)} onClick={entries[index]?.go}>
                        {entry.kind ? (
                          <>
                            <PaletteKindIcon kind={entry.kind} />
                            <span><strong>{entry.label}</strong><small className="hint">{entry.hint}</small></span>
                          </>
                        ) : (
                          <>
                            <strong>{entry.label}</strong>
                            {entry.hint ? <small className="hint"> · {entry.hint}</small> : null}
                          </>
                        )}
                      </button>
                    </li>
                  )
                })}
                {results(group)}
                {group.id === 'recent' && group.entries.length === 0 && recent.isSuccess ? <li role="presentation" className="hint palette-state">{t('palette.recent.empty')}</li> : null}
              </ul>
            </li>
          ))}
          {entries.length === 0 && step === 'project' ? <li className="hint palette-state">{t('palette.pickProject.empty')}</li> : null}
        </ul>
        <small className="hint">{t('palette.hint')}</small>
      </div>
    </Dialog>
  )
}
