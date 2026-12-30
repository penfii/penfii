import { Fragment, useEffect, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { PluggableList } from 'unified'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { FieldChange, RevisionDetail, RevisionSnapshot, RevisionSummary, Ticket, TicketField } from '@penfii/contracts'
import { api } from '../../api'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { notify } from '../../design/notices'
import { Button } from '../../design/ui'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { QueryError, lostRead } from '../../ui/QueryError'
import { isAccessRefusal } from '../../ui/accessRefusal'
import type { useHistoryAddress } from '../history/historyAddress'
import { HistoryView, type HistoryEntry, type HistorySide } from '../history/HistoryView'
import { useHeld } from '../history/useHeld'
import { formatChangeValue } from './ChangeLine'
import { workQueries } from './queries'
import { refreshTicket } from './refresh'
import { restoreReason, revisionSummary } from './revisionText'
import { TicketMarkdownView } from './TicketMarkdown'
import { errorCode, errorDetails } from './ticketModel'
import { koreanParticle } from '../../i18n/koreanParticle'
import { lastUserId, sessionIsOver } from '../../app/userBoundary'
import { UNNAMED, changedFields, snapshotFields, type SnapshotField } from './ticketSnapshot'
import { noAnswer } from '../../ui/lostAnswer'
import './ticketHistory.css'

/** What a restore can bring back; the status, the parent and the requester follow their own rules. */
const RESTORABLE = ['title', 'description', 'type', 'priority', 'assignee', 'dueOn', 'labels', 'estimate', 'schedule'] as const

/** The comparison a restore was chosen from, with the Ticket's text of that same revision. */
type Seen = { detail: RevisionDetail; title: string; content: string }
/** A choice that was open when the Ticket's window was torn down, by the Project the Ticket was in (a move does that). */
const choiceOpen = new Map<string, { projectId: string; userId: string | null; at: number }>()
/** A move tears the window down and puts it up again at once; later it is another opening. */
const MOVE_MS = 10_000

type Preview = {
  /** Which opening of the choice this is: a late answer belongs to the one that asked. */
  id: number
  revision: number
  seen: Seen | null
  selected: ReadonlySet<TicketField>
  changed: boolean
  unread: boolean
  problem: string | null
  busy: boolean
  /** The reads made to bring the Ticket and the comparison to one revision: how many since they last agreed. */
  tries: number
  reading: boolean
  failed: boolean
}

const NUMBER = /^[1-9]\d*$/

type Translate = ReturnType<typeof useI18n>['t']

const LABELS_SHOWN = 5
const shown = (field: SnapshotField | TicketField, value: FieldChange['from'], t: Translate, locale: string) => {
  const unnamed = (one: string | null) => (one === UNNAMED ? t('work.actor.unknown') : one)
  return formatChangeValue(field as TicketField, Array.isArray(value) ? value.map(unnamed) as typeof value : unnamed(value), t, locale)
}
/** A value of the restore table: of many labels the first ones, and how many more there are. */
const brief = (field: TicketField, value: FieldChange['from'], t: Translate, locale: string) =>
  field === 'labels' && Array.isArray(value) && value.length > LABELS_SHOWN
    ? `${shown(field, value.slice(0, LABELS_SHOWN) as typeof value, t, locale)} ${t('work.history.more.labels', { n: String(value.length - LABELS_SHOWN) })}`
    : shown(field, value, t, locale)
const fieldName = (field: SnapshotField | TicketField, t: Translate) => t(`work.field.${field}` as 'work.field.title')

/** "Field, before, after": the values that differ between two stored revisions. */
function Changes({ rows }: { rows: ReturnType<typeof changedFields> }) {
  const { t, locale } = useI18n()
  return (
    <table className="ticket-history-fields">
      <thead><tr><th scope="col">{t('work.history.field')}</th><th scope="col">{t('work.history.before')}</th><th scope="col">{t('work.history.after')}</th></tr></thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.field}>
            <th scope="row">{fieldName(row.field, t)}</th>
            {row.parts ? (['from', 'to'] as const).map((side) => (
              <td key={side}>
                {row.parts![side].length === 0 ? shown(row.field, null, t, locale) : row.parts![side].map((part, index) => {
                  const name = shown('type', part.name, t, locale)
                  const Mark = !part.marked ? 'span' : side === 'from' ? 'del' : 'ins'
                  return <Fragment key={index}>{index > 0 ? ', ' : null}<Mark>{name}</Mark></Fragment>
                })}
              </td>
            )) : <>
              <td><del>{shown(row.field, row.from, t, locale)}</del></td>
              <td><ins>{shown(row.field, row.to, t, locale)}</ins></td>
            </>}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Everything a revision stored, as it was named then. */
function Stored({ snapshot }: { snapshot: RevisionSnapshot }) {
  const { t, locale } = useI18n()
  return (
    <>
      <table className="ticket-history-fields">
        <thead><tr><th scope="col">{t('work.history.field')}</th><th scope="col">{t('work.history.value')}</th></tr></thead>
        <tbody>
          {snapshotFields(snapshot).map((stored) => (
            <tr key={stored.field}><th scope="row">{fieldName(stored.field, t)}</th><td>{shown(stored.field, stored.value, t, locale)}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="hint">{t('work.history.notStored')}</p>
    </>
  )
}

export type TicketHistoryProps = {
  ticket: Ticket
  canEdit: boolean
  address: ReturnType<typeof useHistoryAddress>
}

/**
 * A Ticket's history (PFI-349): each saved revision against the one before it in the list (numbers can have gaps), the
 * whole Ticket as it was, and putting chosen fields back after seeing what that changes.
 */
export function TicketHistory({ ticket, canEdit, address }: TicketHistoryProps) {
  const { t, locale } = useI18n()
  const client = useQueryClient()
  const list = useInfiniteQuery(workQueries.history(ticket.id))
  const items: RevisionSummary[] | undefined = lostRead(list) ? undefined : list.data?.pages.flatMap((page) => page.items)
  const attachments = useQuery(queries.ticketAttachments(ticket.id)).data

  // What is being read stays, though others go on saving (PFI-346).
  const [generation, setGeneration] = useState(0)
  const newest = items?.[0]?.revisionNo
  const held = useHeld(`${ticket.id}:${String(generation)}`, newest === undefined ? undefined : { revisionNo: newest }, false, (a, b) => a.revisionNo === b.revisionNo)

  const record = address.record ?? 'current'
  const asked = record === 'current' ? held.held?.revisionNo ?? null : NUMBER.test(record) ? Number(record) : null
  const chosen = useQuery({ ...queries.ticketSnapshot(ticket.id, asked ?? 0), enabled: asked !== null, retry: false })
  // The server answers the row that holds the number (after a restore of a backup the current number has none of its own).
  const selectedNo = chosen.data?.revisionNo ?? asked
  const at = items && selectedNo !== null ? items.findIndex((item) => item.revisionNo === selectedNo) : -1
  const hasMore = list.hasNextPage
  // The row before the chosen one can be on a page that is not loaded yet.
  const needsMore = !!items && hasMore && selectedNo !== null
    && (at < 0 ? selectedNo < (items.at(-1)?.revisionNo ?? 0) : at === items.length - 1)
  const { fetchNextPage, isFetchingNextPage, isFetchNextPageError } = list
  useEffect(() => {
    if (needsMore && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage()
  }, [needsMore, isFetchingNextPage, isFetchNextPageError, fetchNextPage, items?.length])

  const compare = address.compare
  const previous = at >= 0 ? items?.[at + 1]?.revisionNo ?? null : null
  const first = !needsMore && !!items && at >= 0 && at === items.length - 1
  const baseNo = compare !== null && NUMBER.test(compare) && Number(compare) !== selectedNo ? Number(compare) : previous
  const other = useQuery({ ...queries.ticketSnapshot(ticket.id, baseNo ?? 0), enabled: baseNo !== null, retry: false })

  const [preview, setPreview] = useState<Preview | null>(null)
  // The values now, and whether each can be put back: read while a restore is being chosen, again after every change.
  const detail = useQuery({ ...queries.ticketRevision(ticket.id, preview?.revision ?? 0), enabled: preview !== null, retry: false, refetchOnMount: 'always' })
  const current = detail.data
  // While a restore is under way the change seen may be its own: the answer or the refusal decides.
  if (preview && !preview.busy && current && !detail.isFetching && current.revisionNo === preview.revision
    && preview.seen?.detail.currentRevisionNo !== current.currentRevisionNo && ticket.revisionNo === current.currentRevisionNo) {
    const open = new Set(current.restorable.filter((item) => item.applicable).map((item) => item.field))
    setPreview({
      ...preview,
      seen: { detail: current, title: ticket.title, content: ticket.descriptionMd },
      selected: new Set([...preview.selected].filter((field) => open.has(field))),
      changed: preview.seen !== null,
      unread: false,
      problem: null,
      tries: 0,
      failed: false,
    })
  }

  // The comparison and the Ticket can each be behind (a Ticket opened outside its Project has no feed; a notice can be
  // lost): the window reads the one that is behind, one read at a time, and gives up after two.
  const behind = preview && !preview.busy && current && current.revisionNo === preview.revision && !detail.isFetching
    && current.currentRevisionNo !== ticket.revisionNo ? (current.currentRevisionNo > ticket.revisionNo ? 'ticket' : 'comparison') : null
  const mayRead = behind !== null && preview !== null && !preview.reading && !preview.failed && preview.tries < 2
  const reading = useRef(false)
  const refetchDetail = detail.refetch
  useEffect(() => {
    if (!mayRead || reading.current || !preview) return
    // A read may have ended and not be drawn yet: ask the cache before asking the server again.
    const read1 = client.getQueryData<Ticket>(queryKeys.ticket(ticket.id))?.revisionNo
    const read2 = client.getQueryData<RevisionDetail>(queryKeys.ticketRevision(ticket.id, preview.revision))?.currentRevisionNo
    if (read1 !== undefined && read1 === read2) return
    reading.current = true
    setPreview((open) => (open ? { ...open, reading: true, tries: open.tries + 1 } : open))
    const read = behind === 'ticket'
      ? client.refetchQueries({ queryKey: queryKeys.ticket(ticket.id), exact: true }, { throwOnError: true })
      : refetchDetail({ throwOnError: true })
    const done = (failed: boolean) => {
      reading.current = false
      setPreview((open) => (open ? { ...open, reading: false, failed } : open))
    }
    read.then(() => done(false), () => done(true))
  }, [mayRead, behind, preview, client, ticket.id, refetchDetail])
  const readAgain = () => {
    setPreview((open) => (open ? { ...open, tries: 0, failed: false } : open))
    if (lostRead(detail)) void detail.refetch()
  }

  const [movedAway] = useState(() => {
    const left = choiceOpen.get(ticket.id)
    return left !== undefined && left.userId === lastUserId() && Date.now() - left.at < MOVE_MS && left.projectId !== ticket.projectId
  })
  const torn = useRef({ choice: false, projectId: ticket.projectId })
  useEffect(() => { torn.current = { choice: preview !== null, projectId: ticket.projectId } })
  useEffect(() => {
    choiceOpen.delete(ticket.id)
    return () => {
      // Torn down with the window still in the address: not closed by the person.
      if (torn.current.choice && !sessionIsOver() && window.location.search.includes('history=')) choiceOpen.set(ticket.id, { projectId: torn.current.projectId, userId: lastUserId(), at: Date.now() })
    }
  }, [ticket.id])
  // Leaving the choice (another version, the browser's Back) drops it: no answer of it is shown under another one.
  if (preview && selectedNo !== null && preview.revision !== selectedNo) setPreview(null)
  const onScreen = useRef<number | null>(null)
  useEffect(() => { onScreen.current = preview?.id ?? null })
  const openings = useRef(0)

  const mounted = useRef(true)
  // A window opened by a link has no button that opened it: the focus goes to the one that would have.
  const linked = useRef(address.linked)
  useEffect(() => {
    mounted.current = true
    const byLink = linked.current
    return () => {
      mounted.current = false
      if (byLink) queueMicrotask(() => document.querySelector<HTMLElement>('[data-history-open]')?.focus())
    }
  }, [])

  const versionName = (no: number) => t('work.history.version', { revision: String(no) })
  const who = (revision: { actorName: string | null; via?: string | null; recordedAt: string }) => (
    <>
      {revision.actorName ?? t('work.actor.unknown')}
      {revision.via ? <> · <span className="via-chip" title={revision.via}>{t('work.activity.via', { client: revision.via })}</span></> : null}
      {' · '}{formatMessageTime(revision.recordedAt, locale)}
    </>
  )
  const currentRow = items?.find((item) => item.revisionNo <= ticket.revisionNo)?.revisionNo

  const entries: HistoryEntry[] | undefined = items?.map((item, index) => ({
    id: String(item.revisionNo),
    label: versionName(item.revisionNo),
    current: item.revisionNo === currentRow,
    first: index === items.length - 1 && !hasMore,
    detail: who(item),
    note: revisionSummary(item, t) || undefined,
  }))

  const bases = (items ?? []).filter((item) => item.revisionNo !== selectedNo).map((item) => ({ id: String(item.revisionNo), name: versionName(item.revisionNo) }))
  // A revision named by the address that the list has not reached yet.
  if (baseNo !== null && !bases.some((option) => option.id === String(baseNo))) bases.push({ id: String(baseNo), name: versionName(baseNo) })

  const sideOf = (query: UseQueryResult<RevisionDetail>): HistorySide | undefined => {
    const snapshot = lostRead(query) ? undefined : query.data?.snapshot
    return snapshot && query.data ? { name: versionName(query.data.revisionNo), title: snapshot.title, content: snapshot.descriptionMd } : undefined
  }
  const after = sideOf(chosen)
  const before = first && baseNo === null ? null : baseNo === null ? undefined : sideOf(other)
  // The older side stands first, whichever of the two was chosen in the list.
  const swapped = before != null && baseNo !== null && selectedNo !== null && baseNo > selectedNo

  const failed = [list, ...(asked !== null ? [chosen] : []), ...(baseNo !== null ? [other] : []), ...(preview ? [detail] : [])].find(lostRead)
  // The right to read was taken while the window is open: say that, with nothing to try again (PFI-347).
  const refused = isAccessRefusal(list.error) || (failed !== undefined && isApiError(failed.error) && failed.error.status === 403 && isAccessRefusal(failed.error))
  const status = refused ? { error: <p className="hview-note" role="status">{t('work.history.gone')}</p> }
    : (record !== 'current' && asked === null) || (failed !== undefined && failed !== list && isApiError(failed.error) && failed.error.status === 404) ? 'missing' as const
    : failed ? { error: <QueryError query={failed} message={t('work.history.detailError')} compact /> }
      // The row before this one is on a page that could not be read.
      : needsMore && isFetchNextPageError ? { error: <QueryError query={{ error: list.error, refetch: fetchNextPage }} message={t('work.history.loadError')} compact /> }
      : !after || before === undefined ? 'loading' as const : undefined

  const render = (source: string, plugins: PluggableList | undefined, key: string) =>
    <TicketMarkdownView source={source} attachments={attachments} rehypeExtra={plugins} headingIdPrefix={`hview-${ticket.id}-${key}-`} />

  const older = swapped ? chosen.data?.snapshot : other.data?.snapshot
  const newer = swapped ? other.data?.snapshot : chosen.data?.snapshot
  const fields = before && older && newer ? changedFields(older, newer) : []

  async function restore(wanted: Preview, seen: Seen) {
    setPreview({ ...wanted, busy: true, changed: false, problem: null })
    const stillShown = () => mounted.current && onScreen.current === wanted.id
    const done = (patch: Partial<Preview>) => {
      // Left meanwhile: every refusal is still told, as a notice, and none when the session is over.
      if (!stillShown()) {
        const message = patch.unread ? t('work.history.restoreMoved') : patch.problem
        if (message && !sessionIsOver()) notify({ kind: 'error', message })
        return
      }
      setPreview((open) => (open?.id === wanted.id ? { ...open, busy: false, ...patch } : open))
    }
    try {
      const { restore: outcome, ...restored } = await api.restoreTicket(ticket.id, { expectedRevision: seen.detail.currentRevisionNo, sourceRevision: seen.detail.revisionNo, fields: [...wanted.selected] }, newIdempotencyKey())
      // A replayed or late answer can be older than the Ticket read since.
      client.setQueryData<Ticket>(queryKeys.ticket(ticket.id), (old) => (old && old.revisionNo > restored.revisionNo ? old : restored))
      void refreshTicket(client, ticket.id, ticket.projectId)
      if (restored.revisionNo === seen.detail.currentRevisionNo) return done({ problem: t('work.history.restoreNoChange') })
      const skipped = (outcome?.skipped ?? []).map((item) => `${fieldName(item.field as TicketField, t)}: ${restoreReason(item.reason, t)}`).join(' · ')
      const restoredMessage = t('work.history.restored', { revision: String(restored.revisionNo), to: koreanParticle(String(restored.revisionNo), 'direction') })
      notify({ message: skipped ? `${restoredMessage} ${t('work.history.skipped', { list: skipped })}` : restoredMessage })
      // Never close what the person is reading by then.
      if (stillShown()) address.close()
    } catch (error) {
      const code = errorCode(error)
      if (code === 'version_conflict') {
        // Read again before anything is said: if the Ticket has moved the comparison is renewed above and says so.
        await refreshTicket(client, ticket.id, ticket.projectId)
        done({ unread: true })
      } else if (code === 'restore_not_applicable') {
        const rows = errorDetails(error).fields
        const reasons = Array.isArray(rows)
          ? rows.flatMap((row: unknown) => {
              const item = row as { field?: unknown; reason?: unknown }
              if (typeof item.field !== 'string' || typeof item.reason !== 'string') return []
              return [`${fieldName(item.field as TicketField, t)}: ${restoreReason(item.reason, t)}`]
            })
          : []
        void client.invalidateQueries({ queryKey: queryKeys.ticketRevision(ticket.id, seen.detail.revisionNo) })
        done({ problem: reasons.join(' · ') || t('work.history.restoreError') })
      } else if (isApiError(error) && error.status === 403) done({ problem: t('work.history.restoreForbidden') })
      else if (code === 'file_unusable') done({ problem: t('work.history.restoreFile') })
      else if (code === 'body_too_large') done({ problem: t('work.history.restoreLarge') })
      // There is nothing to press again in a window that was left.
      else done({ problem: t(!noAnswer(error) ? 'work.history.restoreError' : stillShown() ? 'work.history.restoreUnknown' : 'work.history.restoreUnknownLeft') })
    }
  }

  async function reread(wanted: Preview) {
    setPreview({ ...wanted, busy: true })
    await refreshTicket(client, ticket.id, ticket.projectId)
    setPreview((open) => (open ? { ...open, busy: false } : open))
  }

  function toggle(field: TicketField) {
    setPreview((open) => {
      if (!open) return open
      const selected = new Set(open.selected)
      if (selected.has(field)) selected.delete(field)
      else selected.add(field)
      return { ...open, selected, problem: null }
    })
  }

  const previewed = preview && preview.revision === selectedNo ? preview : null
  const seen = previewed?.seen ?? null
  // Why the values now are not (or no longer) being brought up to date, and the way out.
  const stuck = !previewed ? null
    : refused ? <p className="hview-note" role="status">{t('work.history.gone')}</p>
      : previewed.failed || lostRead(detail) ? <p className="hview-note hview-problem" role="alert">{t('work.history.unread')} <button type="button" className="hview-link" onClick={readAgain}>{t('query.retry')}</button></p>
        : behind && !previewed.reading && previewed.tries >= 2 ? <p className="hview-note" role="status">{t('work.history.keepsChanging')} <button type="button" className="hview-link" onClick={readAgain}>{t('history.compareAgain')}</button></p>
          : null
  const source = chosen.data?.snapshot
  const rows = seen ? seen.detail.changesToCurrent.filter((change) => (RESTORABLE as readonly string[]).includes(change.field)) : []
  const restorable = new Map(seen?.detail.restorable.map((item) => [item.field, item]))
  const picked = (field: TicketField) => previewed?.selected.has(field) === true

  const previewNode = previewed && seen ? (
    <fieldset className="ticket-history-pick">
      <legend>{t('work.history.pick')}</legend>
      {rows.length === 0 ? <p className="hint">{t('work.history.noDifference')}</p> : (
        <table className="ticket-history-fields">
          <thead><tr><th scope="col">{t('work.history.field')}</th><th scope="col">{t('work.history.now')}</th><th scope="col">{versionName(seen.detail.revisionNo)}</th></tr></thead>
          <tbody>
            {rows.map((change) => {
              const entry = restorable.get(change.field)
              const reason = entry?.applicable ? null : restoreReason(entry?.reason ?? null, t)
              return (
                <tr key={change.field}>
                  <th scope="row">
                    <label>
                      <input type="checkbox" disabled={reason !== null || previewed.busy} checked={picked(change.field)} onChange={() => toggle(change.field)} />
                      {fieldName(change.field, t)}
                    </label>
                    {reason ? <small className="restore-reason">{reason}</small> : null}
                  </th>
                  {change.field === 'description' ? <td colSpan={2}>{t('work.history.seeBelow')}</td> : <>
                    <td>{brief(change.field as TicketField, change.to, t, locale)}</td>
                    <td>{brief(change.field as TicketField, change.from, t, locale)}</td>
                  </>}
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </fieldset>
  ) : null

  const previewProps = previewed ? {
    busy: previewed.busy,
    heading: t('work.history.chooseHeading', { revision: String(previewed.revision) }),
    note: () => t('work.history.chooseNote'),
    onBack: () => setPreview(null),
    footer: (
      <>
        {!canEdit ? <p role="status">{t('work.history.restoreForbidden')}</p> : null}
        <Button variant="ghost" disabled={previewed.busy} onClick={() => setPreview(null)}>{t('work.history.cancel')}</Button>
        {canEdit && previewed.unread ? (
          <Button disabled={previewed.busy} onClick={() => void reread(previewed)}>{t('work.history.reread')}</Button>
        ) : canEdit ? (
          <Button disabled={previewed.busy || !seen || previewed.selected.size === 0} onClick={() => { if (seen) void restore(previewed, seen) }}>
            {previewed.busy ? t('work.history.restoring') : t('work.history.restoreCount', { n: String(previewed.selected.size) })}
          </Button>
        ) : null}
      </>
    ),
  } : undefined

  // What restoring the chosen fields would do to the text: nothing that is not ticked changes.
  const sides = previewed
    ? seen && source
      ? {
          before: { name: t('work.history.now'), title: seen.title, content: seen.content },
          after: { name: versionName(previewed.revision), title: picked('title') ? source.title : seen.title, content: picked('description') ? source.descriptionMd : seen.content },
        }
      : { before: null, after: undefined }
    : { before: (swapped ? after : before) ?? null, after: swapped ? before ?? undefined : after }

  const actions = canEdit && after && selectedNo !== null && selectedNo !== currentRow ? (
    <Button variant="secondary" onClick={() => setPreview({ id: ++openings.current, revision: selectedNo, seen: null, selected: new Set(), changed: false, unread: false, problem: null, busy: false, tries: 0, reading: false, failed: false })}>{t('work.history.choose')}</Button>
  ) : null

  return (
    <HistoryView
      heading={t('work.history.windowTitle')}
      subject={`${ticket.key} ${ticket.title}`}
      onClose={address.close}
      entries={entries}
      listEnd={refused ? null : lostRead(list) ? <QueryError query={list} message={t('work.history.loadError')} compact />
        : hasMore ? <Button variant="ghost" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>{t('work.history.more')}</Button> : null}
      selected={selectedNo === null ? null : String(selectedNo)}
      onSelect={(id) => { setPreview(null); address.select(id, null) }}
      bases={bases}
      base={baseNo === null ? null : String(baseNo)}
      onBase={(id) => address.select(String(selectedNo), id)}
      before={sides.before}
      after={sides.after}
      swapped={!previewed && swapped}
      status={previewed ? (seen ? undefined : stuck ? { error: stuck } : 'loading') : status}
      render={render}
      preview={previewProps}
      extra={previewed ? { node: previewNode, changes: rows.filter((change) => change.field !== 'title' && change.field !== 'description' && picked(change.field)).length }
        : { node: fields.length > 0 ? <Changes rows={fields} /> : null, changes: fields.length }}
      isNow={selectedNo === currentRow}
      startAtText={address.linked && record !== 'current'}
      meta={chosen.data?.snapshot ? <><p className="hint">{who(chosen.data)}</p><Stored snapshot={chosen.data.snapshot} /></> : null}
      actions={actions}
      banner={(
        <>
          {movedAway && !previewed ? <p className="hview-note" role="status">{t('work.history.movedAway')}</p> : null}
          {previewed && seen ? stuck : null}
          {previewed?.changed ? <p className="hview-note" role="status">{t('work.history.changedMeanwhile')}</p> : null}
          {previewed?.unread ? <p className="hview-note hview-problem" role="alert">{t('work.history.unread')}</p> : null}
          {previewed?.problem ? <p className="hview-note hview-problem" role="alert">{previewed.problem}</p> : null}
          {!previewed && held.newer ? <p className="hview-note" role="status">{t('history.newer')} <button type="button" className="hview-link" onClick={() => setGeneration((n) => n + 1)}>{t('history.compareAgain')}</button></p> : null}
        </>
      )}
    />
  )
}
