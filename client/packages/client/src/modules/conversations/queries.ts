import { queryOptions } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'

/** The conversation reads that are not shared with other modules. Each request gets the query's signal. */
export const conversationQueries = {
  webhooks: (channelId: string) => queryOptions({ queryKey: queryKeys.channelWebhooks(channelId), queryFn: ({ signal }) => withSignal(signal, () => api.listChannelWebhooks(channelId)) }),
  /** The text of a channel composer that the server kept, for a conversation that can no longer be opened. */
  keptComposerText: (conversationId: string) => queryOptions({
    queryKey: queryKeys.keptDraft(conversationId),
    queryFn: ({ signal }) => withSignal(signal, () => api.getKeptDraftText('CHANNEL_COMPOSE', conversationId)),
    retry: false,
    staleTime: Infinity,
  }),
}
