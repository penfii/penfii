import type { QueryClient, QueryKey } from '@tanstack/react-query'
import { invalidateNoted } from './ownWrites'

/**
 * Reads the key again, noted as this tab's own read, without cutting off a first read on its way: the query client lets
 * that one finish and reads once more (`followFirstReads`).
 */
export function readAgain(queryClient: QueryClient, queryKey: QueryKey): Promise<unknown> {
  return invalidateNoted(queryClient, queryKey, { keepFirstReads: true })
}
