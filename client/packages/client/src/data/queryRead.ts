import { isCancelledError } from '@tanstack/react-query'

/** Retry a shared query read once when another observer cancels it during invalidation. */
export async function retryCancelledRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (!isCancelledError(error)) throw error
    return read()
  }
}

/** A refetch can resolve with its previous successful data after cancellation; require new data before trusting it. */
export function hasFreshQueryResult<T extends { isSuccess: boolean; dataUpdatedAt: number }>(result: T, previousUpdatedAt: number): boolean {
  return result.isSuccess && result.dataUpdatedAt > previousUpdatedAt
}
