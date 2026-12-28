import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { isApiError, withSignal } from '@penfii/api-client'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'

const ACTIVITY_PAGE = 10
const HISTORY_PAGE = 20

/** The reads of the Ticket panel, the planning dialog and the key links. Each request gets the query's signal. */
export const workQueries = {
  activity: (ticketId: string) => infiniteQueryOptions({
    queryKey: queryKeys.ticketActivity(ticketId),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getTicketActivity(ticketId, { limit: ACTIVITY_PAGE, before: pageParam })),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
  history: (ticketId: string) => infiniteQueryOptions({
    queryKey: queryKeys.ticketHistory(ticketId),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.getTicketRevisions(ticketId, { limit: HISTORY_PAGE, before: pageParam })),
    initialPageParam: null as number | null,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  }),
  mirrors: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticketMirrors(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.listTicketMirrors(ticketId)) }),
  /** Whether a Ticket may still name the Doc it is made from: asked anew each time and not kept. */
  docSource: (docId: string, projectId: string, commentId: string | undefined) => queryOptions({
    queryKey: queryKeys.docTicketSource(docId, projectId, commentId),
    queryFn: ({ signal }) => withSignal(signal, () => api.docTicketSource(docId, projectId, commentId)),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  }),
  planningDeletePreview: (kind: 'sprints' | 'milestones', id: string) => queryOptions({
    queryKey: queryKeys.planningDeletePreview(kind, id),
    queryFn: ({ signal }) => withSignal(signal, () => api.planningDeletePreview(kind, id)),
    retry: false,
  }),
  byKey: (workspaceId: string, key: string) => queryOptions({
    queryKey: queryKeys.ticketByKey(workspaceId, key.toUpperCase()),
    queryFn: ({ signal }) => withSignal(signal, () => api.getTicketByKey(workspaceId, key)),
    retry: false,
  }),
  /** A key without a Workspace: asked in one after another, in `workspaceIds` order, until one has it. */
  link: (key: string, workspaceIds: string[]) => queryOptions({
    queryKey: queryKeys.ticketLink(key.toUpperCase(), workspaceIds),
    queryFn: async ({ signal }) => {
      for (const workspaceId of workspaceIds) {
        try {
          const { ticket } = await withSignal(signal, () => api.getTicketByKey(workspaceId, key))
          return { workspaceId, ticket }
        } catch (cause) {
          // Not in this workspace (or not visible there): try the next one. Anything else is a real failure.
          if (!isApiError(cause) || (cause.status !== 404 && cause.status !== 403)) throw cause
        }
      }
      return null
    },
    retry: false,
  }),
}
