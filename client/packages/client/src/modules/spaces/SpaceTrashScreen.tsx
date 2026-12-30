import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { TrashedSpace } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Tabs, useConfirm } from '../../design/ui'
import { notify } from '../../design/notices'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { useIsMobile } from '../../design/useIsMobile'
import { readAgain } from '../../data/readAgain'
import { queryKeys } from '../../data/queryKeys'
import { LoadMore } from '../work/LoadMore'
import { useAdminAction } from '../admin/useAdminAction'
import { useSpaceCommand } from './useSpaceCommand'
import { usePurgeDoc, useRestoreDoc } from '../docs/DocTrash'
import { SpacePurgeDialog } from './SpacePurgeDialog'
import { TrashCleanupSettings } from './TrashCleanupSettings'
import { LifecycleRowView, type RowState } from './LifecycleRowView'
import { lifecycleKeys } from './lifecycleQueries'
import { purgeQueries } from './purgeQueries'
import { rowKey, rowLabel, rowPlace, rowProjectId, type LifecycleRow, type RowKind } from './lifecycleRows'
import { useLifecycleLists, type LifecycleFilters, type LifecycleMode } from './useLifecycleLists'
import './lifecycle.css'
import { noAnswer } from '../../ui/lostAnswer'

type Action = 'restore' | 'unarchive' | 'trash'

/**
 * Settings > Workspace > Archive and trash (PFI-156, PFI-170, PFI-194): what the person may restore or unarchive, found in
 * one place, in two tabs. The trash holds what was moved there (hidden from lists, search and links, kept until it is restored or
 * deleted for good); the archive holds what is kept read-only. Projects and channels are listed with Tickets, each with the actions
 * its kind supports and nothing else: restore, delete for good (a confirmation that says what goes and asks for the name, or for a
 * Ticket a plain one), unarchive, move to the trash. A row never promises a date nothing will keep: the automatic deletion shows
 * the server's date only while the clean-up is on. Several rows can be chosen and restored (or unarchived) at once, item by
 * item: those that fail stay chosen. Below the trash sits the Workspace's clean-up setting (PFI-195). A new kind of row (Docs) is
 * added in `lifecycleRows.ts` and `useLifecycleLists.ts`; nothing here is specific to a kind except the three action calls below.
 */
export function SpaceTrashScreen(props: Parameters<typeof SpaceTrashScreenBody>[0]) {
  // The screen's texts are a catalog part (`lifecycle`): nothing is drawn until they are in.
  return <CatalogPart name="lifecycle"><SpaceTrashScreenBody {...props} /></CatalogPart>
}

function SpaceTrashScreenBody({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const mobile = useIsMobile()
  const queryClient = useQueryClient()
  const { run } = useSpaceCommand(workspaceId)
  const { perform: performAdmin, dialog: reauthDialog } = useAdminAction()
  const { confirm, dialog: confirmDialog } = useConfirm()
  // A Doc the person restores or erases here leaves the list by their own doing: not announced as changed elsewhere.
  const restoreDoc = useRestoreDoc(workspaceId, (docId) => void navigate(`/w/${workspaceId}/docs/${docId}`), (docId) => own.current.add(rowKey('DOC', docId)))
  const purgeDoc = usePurgeDoc(workspaceId, (docId) => own.current.add(rowKey('DOC', docId)))
  const cleanup = useQuery(purgeQueries.settings(workspaceId))
  const [mode, setMode] = useState<LifecycleMode>('trash')
  const [filters, setFilters] = useState<LifecycleFilters>({ text: '', kind: 'all', projectId: '', sort: 'recent' })
  const [purgeItem, setPurgeItem] = useState<TrashedSpace | null>(null)
  const [working, setWorking] = useState<ReadonlyMap<string, RowState>>(new Map())
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [selecting, setSelecting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [announce, setAnnounce] = useState('')
  const list = useRef<HTMLUListElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const focusAt = useRef<number | null>(null)
  const own = useRef(new Set<string>())

  const data = useLifecycleLists(workspaceId, mode, filters)
  const rows = data.rows
  const filtering = filters.text.trim() !== '' || filters.kind !== 'all' || filters.projectId !== ''
  const checkboxes = !mobile || selecting
  const sorted = filters.sort

  const patch = (change: Partial<LifecycleFilters>) => setFilters((current) => ({ ...current, ...change }))
  const clearFilters = () => {
    setFilters((current) => ({ ...current, text: '', kind: 'all', projectId: '' }))
    // The focus goes to the search field: the empty state it was on is gone.
    setTimeout(() => search.current?.focus(), 0)
  }
  const changeTab = (next: string) => {
    if (next !== 'trash' && next !== 'archive') return
    setMode(next)
    setChosen(new Set())
    setSelecting(false)
    setMessage(null)
  }

  // After a row is taken, the focus moves on to the row that took its place.
  useEffect(() => {
    if (focusAt.current === null) return
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button[data-restore]')
    const target = buttons?.[Math.min(focusAt.current, (buttons?.length ?? 1) - 1)]
    if (target) target.focus()
    focusAt.current = null
  }, [rows])

  // What is no longer listed is no longer chosen.
  useEffect(() => {
    const present = new Set(rows.map((row) => row.key))
    setChosen((current) => (current.size === 0 || [...current].every((key) => present.has(key)) ? current : new Set([...current].filter((key) => present.has(key)))))
  }, [rows])

  // A row that leaves the list without this person's doing (another admin restored it, the clean-up took it) is announced
  // politely; the focus stays where it was. A change of the tools is not a removal.
  const seen = useRef<{ mode: LifecycleMode; signature: string; rows: Map<string, string> } | null>(null)
  useEffect(() => {
    const signature = JSON.stringify([filters.text, filters.kind, filters.projectId])
    const now = new Map(rows.map((row) => [row.key, rowLabel(row)] as const))
    const before = seen.current
    if (before && before.mode === mode && before.signature === signature && !data.pending && !data.fetching) {
      for (const [key, label] of before.rows) {
        if (now.has(key)) continue
        if (own.current.delete(key)) continue
        setAnnounce(t('life.removed', { name: label }))
      }
    }
    if (!data.pending && !data.fetching) seen.current = { mode, signature, rows: now }
    else if (before && (before.mode !== mode || before.signature !== signature)) seen.current = null
  }, [rows, mode, filters.text, filters.kind, filters.projectId, data.pending, data.fetching, t])

  const touchTickets = (row: LifecycleRow) => {
    const project = rowProjectId(row)
    const keys: Array<readonly unknown[]> = [lifecycleKeys.ticketTrash(workspaceId), lifecycleKeys.ticketArchive(workspaceId)]
    if (project) keys.push(queryKeys.projectTrash(project), queryKeys.projectArchive(project), queryKeys.projectBoard(project))
    // The person's own change: a list whose first read is on its way (a search just typed) may hold what was before.
    return Promise.all(keys.map((queryKey) => readAgain(queryClient, queryKey)))
  }

  /** One call; true when the server did it. A ticket's refusal says which of the two screens it belongs to. */
  const apply = async (action: Action, row: LifecycleRow): Promise<{ ok: true } | { ok: false; text: string }> => {
    if (row.kind === 'TICKET') {
      try {
        if (action === 'restore') await api.restoreTicketFromTrash(row.id)
        else if (action === 'unarchive') await api.unarchiveTicket(row.id)
        else await api.trashTicket(row.id)
        await touchTickets(row)
        return { ok: true }
      } catch (caught) {
        await touchTickets(row)
        const code = isApiError(caught) ? caught.code : ''
        if (code === 'ticket_trashed') return { ok: false, text: t('life.archive.error.ticketTrashed') }
        if (code === 'not_trashed' || code === 'not_archived' || (isApiError(caught) && caught.status === 404)) return { ok: false, text: t('life.error.changed') }
        if (isApiError(caught) && caught.status === 403) return { ok: false, text: t('life.error.forbidden') }
        return { ok: false, text: noAnswer(caught) ? t('life.failed.unknown') : t('life.error.generic', { name: rowLabel(row) }) }
      }
    }
    const kind = row.kind
    if (kind === 'DOC') return { ok: false, text: t('life.error.generic', { name: rowLabel(row) }) }
    const result = await (action === 'restore' ? run(kind, row.id, 'restore-from-trash', 'TRASHED') : action === 'unarchive' ? run(kind, row.id, 'unarchive', 'ARCHIVED') : run(kind, row.id, 'trash', 'ARCHIVED'))
    await readAgain(queryClient, lifecycleKeys.archive(workspaceId))
    if (result.ok) return { ok: true }
    if (result.failure === 'changed' || result.failure === 'same' || result.failure === 'gone') return { ok: false, text: t('life.error.changed') }
    if (result.failure === 'forbidden') return { ok: false, text: t('life.error.forbidden') }
    if (result.failure === 'trashed') return { ok: false, text: t('life.archive.error.trashed') }
    return { ok: false, text: result.failure === 'uncertain' ? t('life.failed.unknown') : t('life.error.generic', { name: rowLabel(row) }) }
  }

  const done = (action: Action, row: LifecycleRow) => {
    const name = rowLabel(row)
    if (action === 'restore') {
      const archived = row.kind === 'DOC' ? false : row.kind === 'TICKET' ? 'archived' in row.ticket && row.ticket.archived : 'restoresTo' in row.space && row.space.restoresTo === 'ARCHIVED'
      notify({ message: t(archived ? 'life.trash.restoredArchived' : 'life.trash.restored', { name }), action: { label: t('life.open'), run: () => void navigate(rowPlace(workspaceId, row)) } })
    } else if (action === 'unarchive') {
      notify({ message: t('life.archive.unarchived', { name }), action: { label: t('life.open'), run: () => void navigate(rowPlace(workspaceId, row)) } })
    } else {
      notify({ message: t('life.archive.trashed', { name }) })
    }
  }

  const act = async (action: Action, items: LifecycleRow[], index?: number) => {
    if (items.length === 0 || busy) return
    // A Doc's restore may ask for a place and its own dialogs run it: it is never part of a bulk action.
    const doc = items.length === 1 ? items[0] : undefined
    if (doc?.kind === 'DOC' && action === 'restore') {
      restoreDoc.restore({ id: doc.id, title: doc.doc.title, projectId: doc.doc.projectId })
      return
    }
    setBusy(true)
    setMessage(null)
    setWorking(new Map(items.map((row) => [row.key, 'restoring' as RowState])))
    if (index !== undefined) focusAt.current = index
    const failed: Array<{ row: LifecycleRow; text: string }> = []
    let finished = 0
    for (const row of items) {
      own.current.add(row.key)
      const result = await apply(action, row)
      if (result.ok) {
        finished += 1
        if (items.length === 1) done(action, row)
      } else {
        own.current.delete(row.key)
        failed.push({ row, text: result.text })
      }
    }
    setWorking(new Map())
    setBusy(false)
    if (items.length === 1 && failed.length === 1) {
      focusAt.current = null
      setMessage(failed[0]?.text ?? null)
    } else if (items.length > 1) {
      // Several at once: how many went (the one-item messages name the item, so a count read as a name: "Restored '3'.").
      if (failed.length === 0) notify({ message: t(action === 'restore' ? 'life.trash.restoredCount' : action === 'unarchive' ? 'life.archive.unarchivedCount' : 'life.archive.trashedCount', { count: finished }) })
      else setMessage(t('life.trash.partial', { total: items.length, ok: finished, names: failed.map((item) => rowLabel(item.row)).join(', ') }))
    }
    // Those that did not go stay chosen; the rest leave the list.
    setChosen(new Set(failed.map((item) => item.row.key)))
  }

  const purgeTicket = async (row: LifecycleRow) => {
    if (row.kind !== 'TICKET') return
    const ok = await confirm({ title: t('life.purge.ticketTitle', { key: row.ticket.key }), body: t('life.purge.ticketBody', { key: row.ticket.key }), confirmLabel: t('life.purge.confirm') })
    if (!ok) return
    own.current.add(row.key)
    setWorking(new Map([[row.key, 'purging']]))
    let lost = false
    const done = await performAdmin(() => api.purgeTicket(row.id).catch((caught: unknown) => { lost = noAnswer(caught); throw caught }), () => touchTickets(row))
    setWorking(new Map())
    if (done) notify({ message: t('life.purge.done', { name: row.ticket.key }) })
    else {
      own.current.delete(row.key)
      setMessage(lost ? t('life.failed.unknown') : t('life.error.generic', { name: row.ticket.key }))
      await touchTickets(row)
    }
  }

  const purgeDone = (item: TrashedSpace, finished: boolean) => {
    setWorking(new Map())
    // Whatever the answer, the lists are read again: a refusal means the item is not what the person saw.
    void Promise.all([
      readAgain(queryClient, queryKeys.spaceTrash(workspaceId)),
      readAgain(queryClient, queryKeys.space(workspaceId)),
      readAgain(queryClient, queryKeys.all.favorites),
    ])
    if (finished) {
      setPurgeItem(null)
      focusAt.current = 0
      own.current.add(`${item.kind}:${item.id}`)
      notify({ message: t('life.purge.done', { name: item.kind === 'CHANNEL' ? `#${item.name}` : item.name }) })
    }
  }

  const toggle = (row: LifecycleRow) =>
    setChosen((current) => {
      const next = new Set(current)
      if (next.has(row.key)) next.delete(row.key)
      else next.add(row.key)
      return next
    })

  const choose = rows.filter((row) => chosen.has(row.key))
  const primary: Action = mode === 'trash' ? 'restore' : 'unarchive'
  const tabs = [
    { id: 'trash', label: t('life.tab.trash'), count: data.counts.trash, countMore: data.counts.trashMore },
    { id: 'archive', label: t('life.tab.archive'), count: data.counts.archive },
  ]
  const empty = !data.pending && !data.failed && data.unfiltered === 0
  const kinds: RowKind[] = ['PROJECT', 'CHANNEL', 'TICKET', 'DOC']
  const idPrefix = 'life-panel'

  return (
    <div className="page-scroll life-trash">
      <header className="page-intro">
        <h1>{t('life.trash.title')}</h1>
        <p>{t('life.trash.lead')}</p>
      </header>
      <Tabs tabs={tabs} value={mode} onChange={changeTab} idPrefix={idPrefix} />
      <div className="life-trash-body" role="tabpanel" id={`${idPrefix}-${mode}`} aria-labelledby={`${idPrefix}-tab-${mode}`}>
        <p className="board-note" role="note">
          {mode === 'archive' ? t('life.archive.note') : cleanup.data?.spaceCleanupEnabled ? t('life.trash.keepAuto') : t('life.trash.keep')}
        </p>
        {data.failed ? (
          <p className="board-error" role="alert">
            {t(mode === 'trash' ? 'life.trash.loadError' : 'life.archive.loadError')} <Button type="button" variant="secondary" onClick={data.retry}>{t('life.trash.retry')}</Button>
          </p>
        ) : null}
        {!data.failed && data.refreshFailed ? (
          <p className="board-error" role="alert">
            {t('life.trash.staleError')} <Button type="button" variant="secondary" onClick={data.retry}>{t('life.trash.retry')}</Button>
          </p>
        ) : null}
        {data.pending ? <p className="hint" role="status">{t('life.trash.loading')}</p> : null}
        {empty ? (
          <section className="empty-state">
            <h2>{t(mode === 'trash' ? 'life.trash.empty' : 'life.archive.empty')}</h2>
            <p>{t(mode === 'trash' ? 'life.trash.emptyBody' : 'life.archive.emptyBody')}</p>
          </section>
        ) : null}
        {!empty && !data.failed && !data.pending ? (
          <>
            <div className="list-tools">
              <input ref={search} type="search" aria-label={t('life.trash.search')} placeholder={t('life.trash.search')} value={filters.text} onChange={(event) => patch({ text: event.target.value })} />
              <select aria-label={t('life.trash.kind')} value={filters.kind} onChange={(event) => patch({ kind: event.target.value as LifecycleFilters['kind'] })}>
                <option value="all">{t('life.trash.kind.all')}</option>
                {kinds.filter((kind) => kind !== 'DOC' || mode === 'trash').map((kind) => <option key={kind} value={kind}>{t(`life.trash.kind.${kind}`)}</option>)}
              </select>
              <select aria-label={t('life.trash.project')} value={filters.projectId} onChange={(event) => patch({ projectId: event.target.value })}>
                <option value="">{t('life.trash.project.all')}</option>
                {data.projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
              <select aria-label={t('life.trash.sort')} value={sorted} onChange={(event) => patch({ sort: event.target.value as LifecycleFilters['sort'] })}>
                <option value="recent">{t(mode === 'trash' ? 'life.trash.sort.recent' : 'life.archive.sort.recent')}</option>
                <option value="name">{t('life.trash.sort.name')}</option>
              </select>
              <small className="field-hint" role="status">{t(data.more.hasNextPage ? 'life.trash.countMore' : 'life.trash.count', { count: rows.length })}</small>
              {mobile ? <Button type="button" variant="secondary" aria-pressed={selecting} onClick={() => { setSelecting((on) => !on); setChosen(new Set()) }}>{t('life.trash.select')}</Button> : null}
            </div>
            {message ? <p className="board-error" role="alert">{message}</p> : null}
            {choose.length > 0 ? (
              <div className="life-trash-bar" role="group" aria-label={t('life.trash.selected', { count: choose.length })}>
                <strong>{t('life.trash.selected', { count: choose.length })}</strong>
                <span className="row-actions">
                  <Button type="button" variant="secondary" disabled={busy} onClick={() => setChosen(new Set())}>{t('life.trash.clearSelection')}</Button>
                  <Button type="button" disabled={busy} onClick={() => void act(primary, choose)}>{t(mode === 'trash' ? 'life.trash.restore' : 'life.archive.unarchive')}</Button>
                </span>
              </div>
            ) : null}
            {rows.length === 0 && filtering ? (
              <section className="empty-state">
                <h2>{t('life.trash.noMatch')}</h2>
                <p>{[filters.text.trim() ? `'${filters.text.trim()}'` : null, filters.kind !== 'all' ? t('life.trash.noMatch.kind', { kind: t(`life.trash.kind.${filters.kind}`) }) : null, filters.projectId ? t('life.trash.noMatch.project', { project: data.projects.find((project) => project.id === filters.projectId)?.name ?? '' }) : null].filter(Boolean).join(' · ')}</p>
                <div className="empty-actions"><Button type="button" variant="secondary" onClick={clearFilters}>{t('life.trash.clearFilters')}</Button></div>
              </section>
            ) : null}
            <ul ref={list} className="life-trash-list" aria-busy={data.fetching || undefined}>
              {rows.map((row, index) => (
                <LifecycleRowView
                  key={row.key}
                  mode={mode}
                  row={row}
                  selecting={checkboxes}
                  chosen={chosen.has(row.key)}
                  state={working.get(row.key) ?? 'idle'}
                  locked={busy}
                  handlers={{
                    toggle: () => toggle(row),
                    primary: () => void act(primary, [row], index),
                    open: () => void navigate(rowPlace(workspaceId, row)),
                    toTrash: () => void act('trash', [row], index),
                    audit: () => void navigate(`/w/${workspaceId}/settings/admin/audit`),
                    purge: () => {
                      if (row.kind === 'DOC') purgeDoc.purge({ id: row.id, title: row.doc.title })
                      else if (row.kind === 'TICKET') void purgeTicket(row)
                      else if ('trashedAt' in row.space) setPurgeItem(row.space)
                    },
                  }}
                />
              ))}
            </ul>
            <LoadMore list={data.more} labels={{ more: t('life.trash.more'), loading: t('life.trash.loadingMore'), error: t('life.trash.moreError'), retry: t('life.trash.retry') }} />
            <p className="hint">{t('life.trash.sizeHint')}</p>
          </>
        ) : null}
        {/* A removal this person did not make is said here, politely: nothing moves and the focus stays. */}
        <p className="hint life-trash-announce" role="status" aria-live="polite">{announce}</p>
      </div>
      {mode === 'trash' ? <TrashCleanupSettings workspaceId={workspaceId} /> : null}
      {purgeItem ? (
        <SpacePurgeDialog
          key={`${purgeItem.kind}:${purgeItem.id}`}
          item={purgeItem}
          onClose={() => setPurgeItem(null)}
          onStart={() => setWorking(new Map([[`${purgeItem.kind}:${purgeItem.id}`, 'purging']]))}
          onDone={(finished) => purgeDone(purgeItem, finished)}
        />
      ) : null}
      {reauthDialog}
      {restoreDoc.dialogs}
      {purgeDoc.dialogs}
      {confirmDialog}
    </div>
  )
}
