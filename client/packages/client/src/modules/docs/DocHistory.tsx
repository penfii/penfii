import { koreanParticle } from '../../i18n/koreanParticle'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import type { PluggableList } from 'unified'
import { isApiError } from '@penfii/api-client'
import type { DocPage, DocRecord, DocRecordSummary, DocVersion, DocVersionSummary } from '@penfii/contracts'
import { ActionMenu } from '../../design/ActionMenu'
import { layerSteppedBack } from '../../design/sheetHistory'
import { Button } from '../../design/ui'
import { focusIsLost } from '../../design/focusMain'
import { notify } from '../../design/notices'
import { sessionIsOver } from '../../app/userBoundary'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { formatDate, localDay } from '../../format'
import { QueryError, lostRead } from '../../ui/QueryError'
import { isAccessRefusal } from '../../ui/accessRefusal'
import type { useHistoryAddress } from '../history/historyAddress'
import { HistoryView, Segment, useKept, type HistoryEntry, type HistorySide } from '../history/HistoryView'
import { useHeld } from '../history/useHeld'
import { DeleteRecordDialog } from './DeleteRecordDialog'
import { DocMarkdown } from './DocMarkdown'
import { mergeRows, namesRecord, recordOf, versionOf, type HistoryRow } from './docHistoryRows'
import { docQueries } from './queries'
import type { RestoreSource } from './useDocActions'
import { noAnswer } from '../../ui/lostAnswer'

/** The saved page as it was when the window began to be read. */
type Saved = { revisionNo: number; title: string; content: string; updatedAt: string; updatedBy: string | null; latestNo: number | null; latestIsSaved: boolean; known: boolean }
/** `seen` is the saved page the change is shown against; it stays as it was while a restore is under way. */
type Preview = {
  target: string; revision: number; seen: { title: string; content: string; updatedAt: string }
  changed: boolean; unread: boolean; problem: string | null; busy: boolean
}

/** What of the history this browser shows: everything, or the Versions only. */
export const HISTORY_SHOW_KEY = 'penfii.history.show'

/** A version number and the Korean particle that follows it ("3으로", "2로"). */
const numbered = (no: number) => ({ no: String(no), to: koreanParticle(String(no), 'direction') })

export type DocHistoryProps = {
  page: DocPage
  workspaceId: string
  address: ReturnType<typeof useHistoryAddress>
  /** A draft of this page is open or kept: reading and comparing work, restoring waits. */
  restoreBlocked: boolean
  /** Looked at again when Restore is pressed: another tab may have begun a draft since the window was drawn. */
  draftKept: () => boolean
  /** Restores on the server from the revision that was looked at. `same`: nothing differed, so nothing changed. */
  onRestore: (source: RestoreSource, expectedRevision: number) => Promise<'done' | 'same'>
  onCreateVersion: () => Promise<void>
  creating: boolean
}

/**
 * A Doc's history (PFI-348): the saved page and the Versions people made, compared with each other. Restoring shows what
 * it will change first, and is asked for from the revision shown there.
 *
 * Who may edit the page also sees what saves replaced (PFI-357). For anyone else those records are not asked for and not
 * spoken of, and they go from the screen and the cache the moment the right to edit ends.
 */
export function DocHistory({ page, workspaceId, address, restoreBlocked, draftKept, onRestore, onCreateVersion, creating }: DocHistoryProps) {
  const { t, locale } = useI18n()
  const list = useInfiniteQuery(docQueries.versions(page.id))
  const people = useQuery(queries.people(workspaceId))
  const items: DocVersionSummary[] | undefined = lostRead(list) ? undefined : list.data?.pages.flatMap((p) => p.items)
  const canEdit = page.rights.edit && !page.trash
  const [couldEdit, setCouldEdit] = useState(canEdit)
  if (canEdit && !couldEdit) setCouldEdit(true)

  const client = useQueryClient()
  // The server can refuse the records before the page says that the right has ended. They stay away until the page is another.
  const [refusedFor, setRefusedFor] = useState<DocPage | null>(null)
  const mayRecords = canEdit && refusedFor !== page
  const [kept, setKept] = useKept(HISTORY_SHOW_KEY, 'all')
  // A record named by the address is shown though records are filtered out; the choice kept in this browser stays.
  const [named, setNamed] = useState<{ record: string | null; compare: string | null; all: boolean }>({ record: null, compare: null, all: false })
  if (named.record !== address.record || named.compare !== address.compare) {
    setNamed({ record: address.record, compare: address.compare, all: named.all || (kept === 'versions' && (namesRecord(address.record) || namesRecord(address.compare))) })
  }
  const showAll = kept !== 'versions' || named.all
  const wantRecords = mayRecords && showAll
  const recordList = useInfiniteQuery({ ...docQueries.records(page.id), enabled: wantRecords })
  const recordsFailed = wantRecords && lostRead(recordList)
  // Until the first answer the Versions stand alone, as they do when the records cannot be read.
  const recordsPending = wantRecords && !recordsFailed && recordList.data === undefined
  const withRecords = wantRecords && !recordsFailed && !recordsPending
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set())

  // A list read for an earlier revision is asked for again, once: its `isCurrent` says nothing about this one, and what the
  // save replaced may be a new record.
  const known = list.data?.pages[0]?.readAt === page.revisionNo
  useReadAgain(list, known, page.revisionNo)
  useReadAgain(recordList, !wantRecords || recordList.data?.pages[0]?.readAt === page.revisionNo, page.revisionNo)

  // What is being read stays, though others go on saving (PFI-346).
  const [generation, setGeneration] = useState(0)
  const now: Saved | undefined = items && {
    revisionNo: page.revisionNo, title: page.title, content: page.contentMd, updatedAt: page.updatedAt, updatedBy: page.updatedBy,
    latestNo: items[0]?.versionNo ?? null, latestIsSaved: known && (items[0]?.isCurrent ?? false), known,
  }
  const held = useHeld(`${page.id}:${String(generation)}`, now, false, (a, b) => a.revisionNo === b.revisionNo)
  // The same revision read again (an access change hides or shows a reference) replaces the held text.
  const saved = held.held && now && held.held.revisionNo === now.revisionNo
    ? {
        ...held.held, title: now.title, content: now.content,
        ...(held.held.known ? {} : { latestNo: now.latestNo, latestIsSaved: now.latestIsSaved, known: now.known }),
      }
    : held.held

  const record = address.record ?? 'current'
  const selected = record !== 'current' ? record : saved?.latestIsSaved ? String(saved.latestNo) : 'current'
  const selectedNo = versionOf(selected)
  const selectedRecord = recordOf(selected)
  const chosenVersion = useQuery({ ...queries.docVersion(page.id, selectedNo ?? 0), enabled: selectedNo !== null, retry: false })
  const chosenRecord = useQuery({ ...docQueries.record(page.id, selectedRecord ?? ''), enabled: mayRecords && selectedRecord !== null && !gone.has(selected) })

  // A state saved since what is being read is not told until "Compare again".
  const heldRevision = saved?.revisionNo
  const recordItems = useMemo(
    () => (withRecords ? recordList.data?.pages.flatMap((p) => p.items) ?? [] : []).filter((item) => !gone.has(`r${item.id}`) && (heldRevision === undefined || item.sourceRevisionNo < heldRevision)),
    [withRecords, recordList.data, gone, heldRevision],
  )
  const { rows, older } = items && saved
    ? mergeRows({ items, more: list.hasNextPage }, { items: recordItems, more: withRecords && recordList.hasNextPage })
    : { rows: undefined, older: [] }
  const rowOf = (id: string) => rows?.findIndex((row) => row.id === id) ?? -1
  const at = rowOf(selected)
  const chosenRevision = (selectedNo !== null ? chosenVersion.data : chosenRecord.data)?.sourceRevisionNo
  // What stands right below the chosen one; undefined until it is read. The saved page is compared with the last Version,
  // though a record is newer: the changes since somebody last said "this is a version" are what is looked for first.
  const nextBelow = (): string | null | undefined => {
    if (!saved || !rows) return undefined
    if (selected === 'current' && saved.latestNo !== null) return String(saved.latestNo)
    // Is it that Version itself, the same is asked of the one before.
    if (selectedNo !== null && selectedNo > 1 && (!withRecords || (saved.latestIsSaved && selectedNo === saved.latestNo))) return String(selectedNo - 1)
    if (recordsPending) return undefined
    if (selected === 'current') return rows.find((row) => row.kind === 'record')?.id ?? null
    if (!withRecords) return selectedNo === null ? undefined : null
    const next = at >= 0 ? rows[at + 1] : chosenRevision === undefined ? undefined : rows.find((row) => row.revision < chosenRevision)
    return next?.id ?? (older.length > 0 || (at < 0 && chosenRevision === undefined) ? undefined : null)
  }
  const below = nextBelow()
  const asked = address.compare
  const base = asked !== null && asked !== selected && (versionOf(asked) !== null || (asked === 'current' && selected !== 'current') || (mayRecords && recordOf(asked) !== null && !gone.has(asked))) ? asked : below
  const baseNo = versionOf(base ?? null)
  const baseRecordId = recordOf(base ?? null)
  const baseVersion = useQuery({ ...queries.docVersion(page.id, baseNo ?? 0), enabled: baseNo !== null, retry: false })
  const baseRecord = useQuery({ ...docQueries.record(page.id, baseRecordId ?? ''), enabled: mayRecords && baseRecordId !== null })

  // The line below the chosen one can be on a page that is not loaded yet.
  const lists = { versions: list, records: recordList }
  const fetchOlder = () => { for (const name of older) void lists[name].fetchNextPage() }
  const olderBusy = list.isFetching || recordList.isFetching
  const olderFailed = older.map((name) => lists[name]).find((read) => read.isFetchNextPageError)
  const needsOlder = base === undefined && !recordsPending && older.length > 0 && (at >= 0 || chosenRevision !== undefined)
  useEffect(() => {
    if (needsOlder && !olderBusy && !olderFailed) fetchOlder()
  })

  // The right to edit has ended: what the records said goes, not only from the screen.
  const answered = (read: { error: unknown }, code: number) => isApiError(read.error) && read.error.status === code && isAccessRefusal(read.error)
  const recordsRefused = isAccessRefusal(recordList.error) || answered(chosenRecord, 403) || answered(baseRecord, 403)
  if (mayRecords && recordsRefused) setRefusedFor(page)
  const hadRecords = useRef(false)
  useEffect(() => {
    if (mayRecords) {
      hadRecords.current = true
      return
    }
    // What had the focus may have gone with them (a line, the question before a deletion).
    if (hadRecords.current && focusIsLost()) focusWindow()
    hadRecords.current = false
    client.removeQueries({ queryKey: queryKeys.docRecords(page.id) })
    client.removeQueries({ queryKey: queryKeys.docRecord(page.id) })
  }, [client, mayRecords, page.id])
  useEffect(() => {
    if (refusedFor) void client.invalidateQueries({ queryKey: queryKeys.doc(page.id), exact: true })
  }, [client, refusedFor, page.id])

  // Deleted by somebody else since the list was read: the line goes, and the next one below takes its place in a comparison.
  const lostLine = mayRecords ? (answered(chosenRecord, 404) && at >= 0 ? selected : answered(baseRecord, 404) && typeof base === 'string' && rowOf(base) >= 0 ? base : null) : null
  useEffect(() => {
    if (lostLine === null) return
    focusOn.current = { id: selected, onlyIfLost: true }
    forget(lostLine)
  })

  const [deleting, setDeleting] = useState<string | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  // A question about a record that has gone, or may no longer be seen, is over. It does not come back with the right.
  const isOver = (id: string) => !mayRecords || gone.has(id)
  if (deleting !== null && (deleting !== selected || isOver(deleting))) setDeleting(null)
  if (preview && recordOf(preview.target) !== null && isOver(preview.target)) setPreview(null)
  // A save seen while the change is being looked at: it is compared again and said, and asked for anew (PFI-348).
  // While a restore is under way the save seen may be its own: the answer or the refusal decides.
  if (preview && !preview.busy && preview.revision !== page.revisionNo) {
    setPreview({ ...preview, revision: page.revisionNo, seen: { title: page.title, content: page.contentMd, updatedAt: page.updatedAt }, changed: true, unread: false, problem: null })
  }

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // A window opened by a link has no button that opened it: the focus goes to the one that would have.
  const linked = useRef(address.linked)
  useEffect(() => () => {
    if (linked.current) queueMicrotask(() => document.querySelector<HTMLElement>('[data-history-open]')?.focus())
  }, [])

  const when = (iso: string) => formatDate(locale, { dateStyle: 'medium', timeStyle: 'short' }, new Date(iso))
  const viaChip = (client: string | null) => (client ? <> · <span className="via-chip" title={client}>{t('docs.via', { client })}</span></> : null)
  const versionName = (no: number) => t('docs.history.item', { no: String(no) })
  const savedName = t('docs.history.saved')
  // A record is called by when its text was written. Two of one minute are told apart by the seconds.
  const stateTime = (iso: string, seconds = false) => {
    const date = new Date(iso)
    const time: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}) }
    const now = new Date()
    if (localDay(date) === localDay(now)) return t('docs.history.today', { time: formatDate(locale, time, date) })
    return formatDate(locale, { ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', ...time }, date)
  }
  const today = localDay(new Date())
  const recordNames = useMemo(() => {
    const minutes = recordItems.map((item) => stateTime(item.writtenAt))
    const count = new Map<string, number>()
    for (const name of minutes) count.set(name, (count.get(name) ?? 0) + 1)
    return new Map(recordItems.map((item, index) => [item.id, count.get(minutes[index]!)! > 1 ? stateTime(item.writtenAt, true) : minutes[index]!]))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stateTime is made of these
  }, [recordItems, locale, t, today])
  const recordName = (item: DocRecordSummary) => recordNames.get(item.id) ?? stateTime(item.writtenAt)
  const rowName = (row: HistoryRow) => (row.kind === 'version' ? versionName(row.item.versionNo) : recordName(row.item))
  const nameOf = (id: string) => {
    if (id === 'current') return savedName
    const row = rows?.[rowOf(id)]
    if (row) return rowName(row)
    const no = versionOf(id)
    const found = no === null ? [chosenRecord.data, baseRecord.data].find((item) => item?.id === recordOf(id)) : undefined
    return no !== null ? versionName(no) : found ? recordName(found) : ''
  }
  const writer = (item: DocRecordSummary) => item.writtenByName ?? t('docs.home.feed.someone')
  /** Who changed the text next: the reason it was kept. */
  const replaced = (item: DocRecordSummary) => {
    if (item.reason === 'interval') return t('docs.history.beforeMore')
    const by = item.replacedVia ? t('docs.history.app', { client: item.replacedVia }) : item.replacedByName
    return t(item.reason === 'title' ? 'docs.history.beforeRename' : 'docs.history.beforeEdit', { by, subject: koreanParticle(by, 'subject') })
  }

  const entries: HistoryEntry[] | undefined = rows && saved ? [
    ...(saved.latestIsSaved ? [] : [{
      id: 'current', label: savedName, current: true,
      detail: <>{people.data?.find((person) => person.userId === saved.updatedBy)?.displayName}{saved.updatedBy ? ' · ' : ''}{when(saved.updatedAt)}</>,
      note: restoreBlocked ? t('docs.history.savedBasis') : undefined,
    }]),
    ...rows.map((row): HistoryEntry => {
      const notes = [
        ...(row.kind === 'record' ? [replaced(row.item)] : row.item.origin === 'beforeRestore' ? [t('docs.history.beforeRestore')] : []),
        ...(row.item.title !== saved.title ? [t('docs.history.otherTitle', { title: row.item.title })] : []),
      ]
      const note = notes.length > 0 ? notes.join(' · ') : undefined
      if (row.kind === 'record') return { id: row.id, label: recordName(row.item), auto: true, detail: <>{writer(row.item)}{viaChip(row.item.writtenVia)}</>, note }
      return {
        id: row.id, label: rowName(row), current: known && row.item.isCurrent, first: row.item.versionNo === 1,
        detail: <>{row.item.createdByName}{viaChip(row.item.via)} · {when(row.item.createdAt)}</>, note,
      }
    }),
  ] : undefined

  const bases: { id: string; name: string }[] = []
  if (saved && typeof below === 'string') {
    const no = versionOf(below)
    bases.push({
      id: below,
      name: no === null ? t('docs.history.previousRecord', { when: nameOf(below) })
        : t(selected === 'current' ? 'docs.history.lastBase' : 'docs.history.previousBase', { no: String(no) }),
    })
  }
  if (saved && selected !== 'current' && !saved.latestIsSaved) bases.push({ id: 'current', name: savedName })
  for (const row of rows ?? []) {
    if (row.id !== selected && !bases.some((option) => option.id === row.id)) bases.push({ id: row.id, name: rowName(row) })
  }
  // One named by the address that the list has not reached yet.
  if (typeof base === 'string' && !bases.some((option) => option.id === base)) bases.push({ id: base, name: nameOf(base) })

  const sideOf = (id: string, version: UseQueryResult<DocVersion>, automatic: UseQueryResult<DocRecord>): HistorySide | undefined => {
    if (id === 'current') return saved && { name: savedName, title: saved.title, content: saved.content }
    if (versionOf(id) !== null) return lostRead(version) || !version.data ? undefined : { name: versionName(version.data.versionNo), title: version.data.title, content: version.data.contentMd }
    if (!mayRecords || gone.has(id) || lostRead(automatic) || !automatic.data) return undefined
    return { name: nameOf(id), title: automatic.data.title, content: automatic.data.contentMd }
  }
  const chosen = saved ? sideOf(selected, chosenVersion, chosenRecord) : undefined
  const other = base === undefined ? undefined : base === null ? null : sideOf(base, baseVersion, baseRecord)
  // The older side stands first, whichever of the two was chosen in the list.
  const baseIsNewer = () => {
    if (typeof base !== 'string' || selected === 'current') return false
    if (base === 'current') return true
    if (baseNo !== null && selectedNo !== null) return baseNo > selectedNo
    const place = rowOf(base)
    if (place >= 0 && at >= 0) return place < at
    const baseRevision = (baseNo !== null ? baseVersion.data : baseRecord.data)?.sourceRevisionNo
    return baseRevision !== undefined && chosenRevision !== undefined && baseRevision > chosenRevision
  }
  const swapped = other != null && baseIsNewer()

  const failed = [
    list,
    ...(selectedNo !== null ? [chosenVersion] : []),
    ...(baseNo !== null ? [baseVersion] : []),
    ...(mayRecords && selectedRecord !== null ? [chosenRecord] : []),
    ...(mayRecords && baseRecordId !== null ? [baseRecord] : []),
    ...(recordsFailed && base === undefined ? [recordList] : []),
  ].find(lostRead)
  const notFound = failed !== undefined && failed !== list && isApiError(failed.error) && failed.error.status === 404
  const recordMissing = (namesRecord(selected) && (selectedRecord === null || !mayRecords || gone.has(selected))) || (notFound && (failed === chosenRecord || failed === baseRecord))
  // The right to read was taken while the window is open: say that, with nothing to try again (PFI-347).
  const refused = isAccessRefusal(list.error) || (failed !== undefined && (failed === chosenVersion || failed === baseVersion) && isApiError(failed.error) && failed.error.status === 403 && isAccessRefusal(failed.error))
  const status = refused ? { error: <p className="hview-note" role="status">{t('docs.history.gone')}</p> }
    : recordMissing ? { error: <p className="hview-note" role="status">{t('docs.history.recordMissing')}</p> }
    : (selected !== 'current' && selectedNo === null && selectedRecord === null) || notFound ? 'missing' as const
    : failed ? { error: <QueryError query={failed} message={t(failed === recordList || failed === chosenRecord || failed === baseRecord ? 'docs.history.recordsError' : 'docs.history.loadError')} compact /> }
    : needsOlder && olderFailed ? { error: <QueryError query={{ error: olderFailed.error, refetch: fetchOlder }} message={t('docs.history.loadError')} compact /> }
      : !saved || !chosen || other === undefined ? 'loading' as const : undefined

  const render = (source: string, plugins: PluggableList | undefined, key: string) =>
    <DocMarkdown workspaceId={workspaceId} source={source} context="document" rehypeExtra={plugins} headingIdPrefix={`hview-${page.id}-${key}-`} />

  const inList = items?.find((item) => item.versionNo === selectedNo)
  const chosenIsSaved = selected === 'current' || (known && (inList?.isCurrent ?? false))

  const reading = useRef(selected)
  // After the chosen line went away the focus goes to the one chosen now, or to the list.
  const focusOn = useRef<{ id: string; onlyIfLost: boolean } | null>(null)
  useEffect(() => {
    reading.current = selected
    const wanted = focusOn.current
    if (wanted?.id !== selected || deleting !== null || lostLine !== null) return
    focusOn.current = null
    if (!wanted.onlyIfLost || focusIsLost()) focusWindow()
  })
  /** A record that is no longer there: its text goes, and the list is read again. */
  function forget(id: string) {
    setGone((before) => new Set(before).add(id))
    client.removeQueries({ queryKey: queryKeys.docRecord(page.id, recordOf(id) ?? '') })
    void client.invalidateQueries({ queryKey: queryKeys.docRecords(page.id) })
  }
  async function afterDelete(id: string, next: string) {
    setDeleting(null)
    // On a phone the question has a step of its own in the browser's history: it is taken back first.
    await layerSteppedBack()
    forget(id)
    notify({ kind: 'success', message: t('docs.history.deleted') })
    if (!mounted.current || reading.current !== id) return
    focusOn.current = { id: next, onlyIfLost: false }
    address.select(next, null)
  }

  async function restore(wanted: Preview) {
    const versionNo = versionOf(wanted.target)
    const recordId = recordOf(wanted.target)
    if (versionNo === null && recordId === null) return
    if (draftKept()) return setPreview({ ...wanted, problem: t('docs.history.restoreEditing') })
    setPreview({ ...wanted, busy: true, problem: null })
    const stillShown = () => mounted.current && onScreen.current === wanted.target
    const done = (patch: Partial<Preview>) => {
      // Left meanwhile: every refusal is still told, as a notice, and none when the session is over.
      if (!stillShown()) {
        const message = patch.unread ? t('docs.history.restoreMoved') : patch.problem
        if (message && !sessionIsOver()) notify({ kind: 'error', message })
        return
      }
      setPreview((open) => (open ? { ...open, busy: false, ...patch } : open))
    }
    try {
      if (await onRestore(recordId !== null ? { recordId, name: nameOf(wanted.target) } : { versionNo: versionNo ?? 0 }, wanted.revision) === 'same') done({ problem: t('docs.history.restoreSame') })
      // Never close what the person is reading by then.
      else if (stillShown()) address.close()
    } catch (error) {
      // No answer at all: it may have been done, and pressing again compares with the page as it is now.
      if (noAnswer(error) || !isApiError(error)) done({ problem: t(stillShown() ? 'docs.history.restoreUnknown' : 'docs.history.restoreUnknownLeft') })
      // The page was read again before this was thrown. If it has moved, the comparison is renewed above and says so;
      // if it has not, it could not be read, and the old revision is not sent again.
      else if (error.status === 409 && error.code === 'version_conflict') done({ unread: true, changed: false })
      else if (error.status === 403) done({ problem: t('docs.history.restoreForbidden') })
      else if (error.status === 404 && recordId !== null) {
        // The window says it in the record's place; to who has left it, it is a notice.
        if (stillShown()) focusOn.current = { id: wanted.target, onlyIfLost: true }
        else done({ problem: t('docs.history.restoreErrorLeft') })
        forget(wanted.target)
      } else if (error.code === 'file_unusable') done({ problem: t(recordId !== null ? 'docs.history.restoreRecordFile' : 'docs.history.restoreFile') })
      else if (error.code === 'body_too_large') done({ problem: t(recordId !== null ? 'docs.history.restoreRecordLarge' : 'docs.history.restoreLarge') })
      else done({ problem: t(stillShown() ? 'docs.history.restoreError' : 'docs.history.restoreErrorLeft') })
    }
  }

  async function reread(wanted: Preview) {
    setPreview({ ...wanted, busy: true })
    await client.refetchQueries({ queryKey: queryKeys.doc(page.id), exact: true })
    setPreview((open) => (open ? { ...open, busy: false } : open))
  }

  const previewed = preview && preview.target === selected && chosen && saved ? preview : null
  const onScreen = useRef<string | null>(null)
  useEffect(() => { onScreen.current = previewed?.target ?? null })
  const same = previewed !== null && !previewed.busy && chosenIsSaved
  const previewNo = versionOf(previewed?.target ?? null)
  const previewProps = previewed ? {
    busy: previewed.busy,
    heading: previewNo === null ? t('docs.history.restoreRecordHeading', { when: nameOf(previewed.target) }) : t('docs.history.restoreHeading', numbered(previewNo)),
    note: (changes: number | null) => `${previewNo === null
      ? t('docs.history.restoreRecordNote', { now: when(previewed.seen.updatedAt), when: nameOf(previewed.target) })
      : t('docs.history.restoreNote', { when: when(previewed.seen.updatedAt), no: String(previewNo) })}${changes === null ? '' : ` ${t('docs.history.restoreCount', { n: String(changes) })}`}`,
    onBack: () => setPreview(null),
    footer: (
      <>
        {!canEdit ? <p role="status">{t('docs.history.restoreForbidden')}</p>
          : restoreBlocked ? <p role="status">{t('docs.history.restoreEditing')}</p>
            : same ? <p role="status">{t('docs.history.restoreSame')}</p>
              : known && items && !items.some((item) => item.isCurrent) ? (
                <p>{previewNo === null ? t('docs.history.restoreRecordKeeps', { ...numbered((items[0]?.versionNo ?? 0) + 1), when: nameOf(previewed.target) }) : t('docs.history.restoreKeeps', numbered((items[0]?.versionNo ?? 0) + 1))}</p>
              ) : null}
        <Button variant="ghost" disabled={previewed.busy} onClick={() => setPreview(null)}>{t('docs.cancel')}</Button>
        {canEdit && previewed.unread ? (
          <Button disabled={previewed.busy} onClick={() => void reread(previewed)}>{t('docs.history.reread')}</Button>
        ) : canEdit ? (
          <Button disabled={previewed.busy || restoreBlocked || same} onClick={() => void restore(previewed)}>
            {previewed.busy ? t('docs.history.restoring') : previewed.problem ? t('docs.history.retry') : previewNo === null ? t('docs.history.restoreRecordNow') : t('docs.history.restoreNo', numbered(previewNo))}
          </Button>
        ) : null}
      </>
    ),
  } : undefined

  const restorable = (selectedNo !== null || selectedRecord !== null) && chosen !== undefined && canEdit
  const policy = withRecords ? recordList.data?.pages[0] : undefined
  const since = policy && formatDate(locale, { ...(new Date(policy.recordedSince).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }), month: 'long', day: 'numeric' }, new Date(policy.recordedSince))
  function show(value: 'all' | 'versions') {
    setPreview(null)
    setKept(value)
    setNamed((before) => ({ ...before, all: false }))
    // What is no longer in the list is not left on screen.
    if (value === 'versions' && (namesRecord(selected) || namesRecord(base ?? null))) address.select(namesRecord(selected) ? 'current' : selected, null)
  }
  return (<>
    <HistoryView
      heading={t('docs.history.title')}
      subject={page.title || t('docs.untitled')}
      onClose={address.close}
      entries={entries}
      listStart={mayRecords && !refused ? (
        <Segment label={t('docs.history.show')} value={showAll ? 'all' : 'versions'} onChange={show} options={[{ id: 'all', name: t('docs.history.showAll') }, { id: 'versions', name: t('docs.history.showVersions') }]} />
      ) : null}
      listEnd={refused ? null : lostRead(list) ? <QueryError query={list} message={t('docs.history.loadError')} compact /> : !rows ? null : (
        <>
          {older.length > 0 ? <Button variant="ghost" disabled={list.isFetchingNextPage || recordList.isFetchingNextPage} onClick={fetchOlder}>{t('docs.history.more')}</Button> : null}
          {recordsFailed ? <QueryError query={recordList} message={t('docs.history.recordsError')} compact /> : null}
          {policy ? (
            <p className="hint hview-list-note">
              {policy.retentionDays > 0 ? t('docs.history.recordsSinceDays', { date: since!, days: String(policy.retentionDays) }) : t('docs.history.recordsSince', { date: since! })}{' '}
              {t(policy.items.length > 0 ? 'docs.history.recordsBefore' : 'docs.history.recordsSoon')}
            </p>
          ) : null}
        </>
      )}
      selected={saved ? selected : null}
      filling={recordsPending || needsOlder}
      onSelect={(id) => { setPreview(null); address.select(id, null) }}
      bases={bases}
      base={base ?? null}
      onBase={(id) => address.select(selected, id)}
      before={previewed && saved ? { name: savedName, title: previewed.seen.title, content: previewed.seen.content } : (swapped ? chosen : other) ?? null}
      after={previewed ? chosen : swapped ? other : chosen}
      swapped={!previewed && swapped}
      status={status}
      render={render}
      preview={previewProps}
      isNow={chosenIsSaved}
      startAtText={address.linked && record !== 'current'}
      isRecord={selectedRecord !== null}
      firstNote={selectedRecord !== null ? <p>{t('docs.history.recordFirst')}</p> : saved && saved.latestNo === null ? (
        <>
          <p>{t(canEdit ? 'docs.history.none' : 'docs.history.noneReader')}</p>
          {canEdit ? (
            <Button variant="secondary" disabled={creating || !page.title.trim()} onClick={() => void onCreateVersion().then(() => setGeneration((n) => n + 1))}>{t('docs.version.create')}</Button>
          ) : null}
        </>
      ) : undefined}
      meta={inList ? <p className="hint">{t('docs.history.madeAt', { name: inList.createdByName, when: when(inList.createdAt) })}{viaChip(inList.via)}</p>
        : selectedRecord !== null && chosenRecord.data ? <p className="hint">{t('docs.history.writtenAt', { name: writer(chosenRecord.data), when: when(chosenRecord.data.writtenAt) })}{viaChip(chosenRecord.data.writtenVia)} · {replaced(chosenRecord.data)}</p> : null}
      actions={restorable ? (<>
        <Button variant="secondary" disabled={restoreBlocked || chosenIsSaved} onClick={() => setPreview({ target: selected, revision: page.revisionNo, seen: { title: page.title, content: page.contentMd, updatedAt: page.updatedAt }, changed: false, unread: false, problem: null, busy: false })}>{t(selectedRecord !== null ? 'docs.history.restoreRecord' : 'docs.history.restore')}</Button>
        {selectedRecord !== null && page.rights.manage ? (
          <ActionMenu label={t('docs.history.recordMore')} items={[{ key: 'delete', label: t('docs.history.delete'), danger: true, onSelect: () => setDeleting(selected) }]} />
        ) : null}
      </>) : null}
      banner={(
        <>
          {previewed?.changed ? <p className="hview-note" role="status">{t('docs.history.restoreChanged')}</p> : null}
          {previewed?.unread ? <p className="hview-note hview-problem" role="alert">{t('docs.history.unread')}</p> : null}
          {previewed?.problem ? <p className="hview-note hview-problem" role="alert">{previewed.problem}</p> : null}
          {!previewed && held.newer ? <p className="hview-note" role="status">{t('history.newer')} <button type="button" className="hview-link" onClick={held.refresh}>{t('history.compareAgain')}</button></p> : null}
          {!previewed && couldEdit && !canEdit ? <p className="hview-note" role="status">{t('docs.history.restoreForbidden')}</p> : null}
          {!previewed && restorable && restoreBlocked ? <p className="hview-note">{t('docs.history.restoreEditing')}</p> : null}
          {!previewed && restorable && !restoreBlocked && chosenIsSaved ? <p className="hview-note">{t('docs.history.restoreSame')}</p> : null}
        </>
      )}
    />
    {deleting !== null && deleting === selected && chosen !== undefined ? (
      <DeleteRecordDialog
        docId={page.id}
        recordId={selectedRecord ?? ''}
        when={nameOf(deleting)}
        mayDelete={page.rights.manage && mayRecords}
        onClose={() => setDeleting(null)}
        onDeleted={() => void afterDelete(deleting, below ?? (saved?.latestIsSaved ? String(saved.latestNo) : 'current'))}
        onGone={() => {
          setDeleting(null)
          focusOn.current = { id: selected, onlyIfLost: false }
          forget(deleting)
        }}
        onForbidden={() => void client.invalidateQueries({ queryKey: queryKeys.doc(page.id), exact: true })}
      />
    ) : null}
  </>)
}

/** The chosen line, or the first thing that can be used. */
function focusWindow() {
  const place = document.querySelector('.hview')
  ;(place?.querySelector<HTMLElement>('.hview-entry[aria-current="true"]') ?? place?.querySelector<HTMLElement>('.hview-entry, .hview-bar button'))?.focus()
}

/** Reads a list once more for a page that has moved on since the list was asked for. */
function useReadAgain({ refetch, isFetching, data }: { refetch: () => unknown; isFetching: boolean; data: unknown }, known: boolean, revision: number) {
  const asked = useRef<number | null>(null)
  useEffect(() => {
    if (known || !data || isFetching || asked.current === revision) return
    asked.current = revision
    void refetch()
  }, [known, data, isFetching, refetch, revision])
}
