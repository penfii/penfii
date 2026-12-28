import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'

/** Keys of the Workspace lists of the archive and the trash (PFI-194): the archive of Projects and channels, and the Tickets of both. */
export const lifecycleKeys = {
  archive: (workspaceId: string) => ['space-archive', workspaceId] as const,
  ticketTrash: (workspaceId: string, list?: object) => (list ? (['space-ticket-trash', workspaceId, list] as const) : (['space-ticket-trash', workspaceId] as const)),
  ticketArchive: (workspaceId: string, list?: object) => (list ? (['space-ticket-archive', workspaceId, list] as const) : (['space-ticket-archive', workspaceId] as const)),
}

const PAGE = 100

/** What the server filters (`enabled` only says whether the list is read at all, so it is not part of the key). */
export type TicketTrashList = { q: string; archived: boolean | null; projectId: string | null; enabled: boolean }
export type TicketArchiveList = { q: string; projectId: string | null; enabled: boolean }

/** The Docs in the trash (PFI-193), a page at a time. Its key sits under `queryKeys.all.docTrash`, so the Doc module's own restore and erase refresh it. */
export const docTrashList = (workspaceId: string, list: { projectId: string | null; enabled: boolean }) =>
  infiniteQueryOptions({
    queryKey: [...queryKeys.all.docTrash(workspaceId), 'unified', list.projectId ?? 'all'] as const,
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getDocTrash(workspaceId, { projectId: list.projectId ?? undefined, cursor: pageParam, limit: PAGE })),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: list.enabled,
    retry: false,
  })

export const lifecycleQueries = {
  spaceArchive: (workspaceId: string) => queryOptions({ queryKey: lifecycleKeys.archive(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listSpaceArchive(workspaceId)), retry: false }),
  /** The trashed Tickets of every Project the person administers, searched and filtered by the server, a page at a time. */
  ticketTrash: (workspaceId: string, list: TicketTrashList) =>
    infiniteQueryOptions({
      queryKey: lifecycleKeys.ticketTrash(workspaceId, { q: list.q.trim(), archived: list.archived, projectId: list.projectId }),
      queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.listWorkspaceTicketTrash(workspaceId, { q: list.q.trim() || undefined, archived: list.archived ?? undefined, projectId: list.projectId ?? undefined, cursor: pageParam, limit: PAGE })),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: list.enabled,
      retry: false,
    }),
  ticketArchive: (workspaceId: string, list: TicketArchiveList) =>
    infiniteQueryOptions({
      queryKey: lifecycleKeys.ticketArchive(workspaceId, { q: list.q.trim(), projectId: list.projectId }),
      queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.listWorkspaceTicketArchive(workspaceId, { q: list.q.trim() || undefined, projectId: list.projectId ?? undefined, cursor: pageParam, limit: PAGE })),
      initialPageParam: undefined as string | undefined,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: list.enabled,
      retry: false,
    }),
  /** Only how many there are, for the tab: one row is read and the totals are what counts. */
  ticketTrashCount: (workspaceId: string) => queryOptions({ queryKey: [...lifecycleKeys.ticketTrash(workspaceId), 'count'] as const, queryFn: ({ signal }) => withSignal(signal, () => api.listWorkspaceTicketTrash(workspaceId, { limit: 1 })), retry: false }),
  ticketArchiveCount: (workspaceId: string) => queryOptions({ queryKey: [...lifecycleKeys.ticketArchive(workspaceId), 'count'] as const, queryFn: ({ signal }) => withSignal(signal, () => api.listWorkspaceTicketArchive(workspaceId, { limit: 1 })), retry: false }),
}
