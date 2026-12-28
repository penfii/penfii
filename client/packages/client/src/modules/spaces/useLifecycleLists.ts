import { useMemo } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { queries } from '../../data/queries'
import { useSettledText } from '../work/LoadMore'
import { docTrashList, lifecycleQueries } from './lifecycleQueries'
import {
  archiveRowOfSpace, archiveRowOfTicket, rowAt, rowProjectId, rowProjectName, rowText, sortRows, trashRowOfDoc, trashRowOfSpace, trashRowOfTicket,
  type ArchiveRow, type LifecycleRow, type RowKind, type TrashRow,
} from './lifecycleRows'

export type LifecycleMode = 'trash' | 'archive'
export type LifecycleFilters = { text: string; kind: 'all' | RowKind; projectId: string; sort: 'recent' | 'name' }

type Paged = { hasNextPage: boolean; isFetchingNextPage: boolean; isFetchNextPageError: boolean; fetchNextPage: () => Promise<unknown> }

/** Whether a row passes the name, kind and Project of the tools (the server already applied the text and Project to Tickets). */
function passes(row: LifecycleRow, kind: LifecycleFilters['kind'], needle: string, projectId: string | null): boolean {
  return (kind === 'all' || kind === row.kind) && (needle === '' || rowText(row).includes(needle)) && (projectId === null || rowProjectId(row) === projectId)
}

/**
 * Newest first, a row may only be shown when no list that still has pages to read can hold a newer one: each list with more
 * pages has been read down to its last row's moment, and a row older than the latest of those moments waits until the next
 * page of that list is read ("Show more"). Without this, a Project trashed long ago showed above Tickets trashed after it
 * that were on the next page, and the list's order changed under the person when they came. By name, the rows are sorted
 * among those that were read; the count then says it is a minimum.
 */
function readDownTo(sources: Array<{ more: boolean; last: string | undefined }>): number | null {
  const moments = sources.filter((source) => source.more && source.last !== undefined).map((source) => Date.parse(source.last as string))
  return moments.length > 0 ? Math.max(...moments) : null
}

/**
 * What the archive and the trash screen shows (PFI-194). The Projects and channels the server lists whole (a Workspace has few,
 * and the list is only what the person runs); they are searched, filtered and sorted here. The Tickets come a page at a time
 * from the Workspace lists, searched by the server over the whole list and narrowed to one Project by the server; the two are
 * merged into one list in the order asked for. The two tabs' counts come from their own cheap reads, so the tab that is not
 * open still says how much it holds.
 */
export function useLifecycleLists(workspaceId: string, mode: LifecycleMode, filters: LifecycleFilters) {
  const text = useSettledText(filters.text)
  const projectId = filters.projectId === '' ? null : filters.projectId
  const wantTickets = filters.kind === 'all' || filters.kind === 'TICKET'
  const keep = { placeholderData: <T,>(previous: T | undefined) => previous }

  const trashSpaces = useQuery({ ...queries.spaceTrash(workspaceId), ...keep })
  const archiveSpaces = useQuery({ ...lifecycleQueries.spaceArchive(workspaceId), ...keep })
  const trashCount = useQuery(lifecycleQueries.ticketTrashCount(workspaceId))
  const archiveCount = useQuery(lifecycleQueries.ticketArchiveCount(workspaceId))
  const ticketTrash = useInfiniteQuery({ ...lifecycleQueries.ticketTrash(workspaceId, { q: text, archived: null, projectId, enabled: mode === 'trash' && wantTickets }), ...keep })
  const ticketArchive = useInfiniteQuery({ ...lifecycleQueries.ticketArchive(workspaceId, { q: text, projectId, enabled: mode === 'archive' && wantTickets }), ...keep })

  // The Docs have no archive and no server search: the whole trash is read a page at a time and narrowed here.
  const docTrash = useInfiniteQuery({ ...docTrashList(workspaceId, { projectId: null, enabled: true }), ...keep })
  const docItems = docTrash.data?.pages.flatMap((page) => page.items) ?? []
  const wantDocs = mode === 'trash' && (filters.kind === 'all' || filters.kind === 'DOC')

  // The Doc trash has no total (each page's rights are checked as it is read), so while it has pages left the count is a minimum.
  const counts = {
    trash: (trashSpaces.data?.length ?? 0) + (trashCount.data?.total ?? 0) + docItems.length,
    trashMore: docTrash.hasNextPage,
    archive: (archiveSpaces.data?.length ?? 0) + (archiveCount.data?.total ?? 0),
  }

  const needle = text.trim().toLowerCase()
  const trashRows = useMemo<TrashRow[]>(() => {
    if (mode !== 'trash') return []
    const spaces = (trashSpaces.data ?? []).map(trashRowOfSpace).filter((row) => passes(row, filters.kind, needle, projectId))
    const tickets = wantTickets ? (ticketTrash.data?.pages.flatMap((page) => page.items) ?? []).map(trashRowOfTicket) : []
    const docs = wantDocs ? (docTrash.data?.pages.flatMap((page) => page.items) ?? []).map(trashRowOfDoc).filter((row) => passes(row, filters.kind, needle, projectId)) : []
    const until = filters.sort === 'recent' ? readDownTo([
      { more: wantTickets && ticketTrash.hasNextPage, last: ticketTrash.data?.pages.at(-1)?.items.at(-1)?.trashedAt },
      { more: wantDocs && docTrash.hasNextPage, last: docTrash.data?.pages.at(-1)?.items.at(-1)?.trashedAt },
    ]) : null
    return sortRows([...spaces, ...tickets, ...docs].filter((row) => until === null || Date.parse(rowAt(row)) >= until), filters.sort)
  }, [mode, trashSpaces.data, ticketTrash.data, ticketTrash.hasNextPage, docTrash.data, docTrash.hasNextPage, filters.kind, filters.sort, needle, projectId, wantTickets, wantDocs])
  const archiveRows = useMemo<ArchiveRow[]>(() => {
    if (mode !== 'archive') return []
    const spaces = (archiveSpaces.data ?? []).map(archiveRowOfSpace).filter((row) => passes(row, filters.kind, needle, projectId))
    const tickets = wantTickets ? (ticketArchive.data?.pages.flatMap((page) => page.items) ?? []).map(archiveRowOfTicket) : []
    const until = filters.sort === 'recent' ? readDownTo([{ more: wantTickets && ticketArchive.hasNextPage, last: ticketArchive.data?.pages.at(-1)?.items.at(-1)?.archivedAt }]) : null
    return sortRows([...spaces, ...tickets].filter((row) => until === null || Date.parse(rowAt(row)) >= until), filters.sort)
  }, [mode, archiveSpaces.data, ticketArchive.data, ticketArchive.hasNextPage, filters.kind, filters.sort, needle, projectId, wantTickets])

  // The Projects the person can narrow to: those of the unfiltered lists.
  const projects = useMemo(() => {
    const found = new Map<string, string>()
    const all: LifecycleRow[] = [
      ...(trashSpaces.data ?? []).map(trashRowOfSpace),
      ...(archiveSpaces.data ?? []).map(archiveRowOfSpace),
      ...(ticketTrash.data?.pages.flatMap((page) => page.items) ?? []).map(trashRowOfTicket),
      ...(ticketArchive.data?.pages.flatMap((page) => page.items) ?? []).map(archiveRowOfTicket),
    ]
    for (const row of all) {
      const id = rowProjectId(row)
      const name = rowProjectName(row)
      if (id && name) found.set(id, name)
    }
    return [...found].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [trashSpaces.data, archiveSpaces.data, ticketTrash.data, ticketArchive.data])

  const spaces = mode === 'trash' ? trashSpaces : archiveSpaces
  const tickets = mode === 'trash' ? ticketTrash : ticketArchive
  const ticketsRead = wantTickets
  const docsRead = wantDocs
  const pending = spaces.isPending || (ticketsRead && tickets.isPending) || (docsRead && docTrash.isPending)
  const failed = (spaces.isError && !spaces.data) || (ticketsRead && tickets.isError && !tickets.isFetchNextPageError && !tickets.data) || (docsRead && docTrash.isError && !docTrash.isFetchNextPageError && !docTrash.data)
  const refreshFailed = spaces.isError || (ticketsRead && tickets.isError && !tickets.isFetchNextPageError) || (docsRead && docTrash.isError && !docTrash.isFetchNextPageError)
  const sources = [...(ticketsRead ? [tickets] : []), ...(docsRead ? [docTrash] : [])]
  const more: Paged = {
    hasNextPage: sources.some((source) => source.hasNextPage),
    isFetchingNextPage: sources.some((source) => source.isFetchingNextPage),
    isFetchNextPageError: sources.some((source) => source.isFetchNextPageError),
    fetchNextPage: () => Promise.all(sources.filter((source) => source.hasNextPage).map((source) => source.fetchNextPage())),
  }
  const unfiltered = mode === 'trash' ? counts.trash : counts.archive
  const retry = () => {
    void spaces.refetch()
    if (ticketsRead) void tickets.refetch()
    if (docsRead) void docTrash.refetch()
    void trashCount.refetch()
    void archiveCount.refetch()
  }
  return { counts, projects, pending, failed, refreshFailed, retry, more, unfiltered, rows: (mode === 'trash' ? trashRows : archiveRows) as LifecycleRow[], fetching: spaces.isFetching || (ticketsRead && tickets.isFetching) || (docsRead && docTrash.isFetching) }
}
