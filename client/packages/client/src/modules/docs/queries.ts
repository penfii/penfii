import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import type { DocActivityKind, DocPage } from '@penfii/contracts'
import { api } from '../../api'
import { readFilled } from '../../data/feedPages'
import { queryKeys } from '../../data/queryKeys'

/** The first page is short, for it is all most people need; who reads on (a link to an old record) gets the server's largest. */
const OLDER_RECORDS = 200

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
    // `readAt`: the revision of the page when the list was asked for, which is what `isCurrent` can be trusted for.
    queryFn: ({ client, pageParam, signal }) => {
      const readAt = client.getQueryData<DocPage>(queryKeys.doc(docId))?.revisionNo
      return withSignal(signal, () => api.getDocVersions(docId, pageParam)).then((page) => ({ ...page, readAt }))
    },
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  }),
  /** The automatic records (PFI-357). Nothing of them is kept once no window shows them: the right to read them may end. */
  records: (docId: string) => infiniteQueryOptions({
    queryKey: queryKeys.docRecords(docId),
    queryFn: ({ client, pageParam, signal }) => {
      const readAt = client.getQueryData<DocPage>(queryKeys.doc(docId))?.revisionNo
      return withSignal(signal, () => api.getDocRecords(docId, pageParam, pageParam === undefined ? undefined : OLDER_RECORDS)).then((page) => ({ ...page, readAt }))
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
    gcTime: 0,
  }),
  record: (docId: string, recordId: string) => queryOptions({
    queryKey: queryKeys.docRecord(docId, recordId),
    queryFn: ({ signal }) => withSignal(signal, () => api.getDocRecord(docId, recordId)),
    gcTime: 0,
    retry: false,
  }),
  ticketReferences: (ticketId: string) => infiniteQueryOptions({
    queryKey: queryKeys.ticketReferences(ticketId),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getTicketReferences(ticketId, pageParam)),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
}
