/** How a history window is written in the address (PFI-346): the chosen record and what it is compared with. */
export const HISTORY_PARAM = 'history'
export const COMPARE_PARAM = 'compare'

/** Another Ticket or Doc opened from here does not take the window along. */
export function dropHistory(params: URLSearchParams): void {
  params.delete(HISTORY_PARAM)
  params.delete(COMPARE_PARAM)
}
