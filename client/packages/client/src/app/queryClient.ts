import { QueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { trackFetchStarts } from '../modules/attention/accessCatchUp'
import { currentFor, DEFAULT_STALE_MS } from './freshness'

/** The app's query client with its production policy (see `freshness.ts`); tests of that policy build their own with it. */
export function createQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: currentFor(DEFAULT_STALE_MS),
        retry: (failureCount, error) => {
          if (isApiError(error) && (error.status === 401 || error.status === 404 || error.status === 409)) return false
          return failureCount < 1
        },
      },
      // Never queued: offline a write is refused at once (see offlineWrites), not held and sent on reconnect.
      mutations: { retry: false, networkMode: 'always' },
    },
  })
  // When each read starts is noted from the first one (PFI-137: an answer is compared with the access version by when it was sent).
  trackFetchStarts(client.getQueryCache())
  return client
}

export const queryClient = createQueryClient()
