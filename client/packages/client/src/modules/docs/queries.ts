import { infiniteQueryOptions } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import type { DocActivityKind } from '@penfii/contracts'
import { api } from '../../api'
import { readFilled } from '../../data/feedPages'
import { queryKeys } from '../../data/queryKeys'

/** The paged reads of the Docs screens. Each request gets the query's signal. */
export const docQueries = {
  /** The full activity list. An empty page that is not the end is followed (a few pages at most) before it is shown as empty. */
  activityFeed: (workspaceId: string, projectId: string | null, kind: DocActivityKind | null) => infiniteQueryOptions({
    queryKey: queryKeys.all.docActivityFull(workspaceId, projectId, kind),
    queryFn: ({ pageParam, signal }) => readFilled((cursor) => withSignal(signal, () => api.getDocActivity(workspaceId, { projectId: projectId ?? undefined, kind: kind ?? undefined, cursor, limit: 30 })), pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
  backrefs: (docId: string, kind: 'DOC' | 'TICKET') => infiniteQueryOptions({
    queryKey: queryKeys.docBackrefs(docId, kind),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getDocReferences(docId, kind, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
  versions: (docId: string) => infiniteQueryOptions({
    queryKey: queryKeys.docVersions(docId),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getDocVersions(docId, pageParam)),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  }),
  ticketReferences: (ticketId: string) => infiniteQueryOptions({
    queryKey: queryKeys.ticketReferences(ticketId),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getTicketReferences(ticketId, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
}
