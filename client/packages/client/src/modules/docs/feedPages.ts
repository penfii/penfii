import type { DocFeedPage } from '@penfii/contracts'

/** How many more pages are read when a page of a Doc feed is empty but not the end. */
export const FEED_FOLLOW_UPS = 3

/**
 * Reads a page of a Doc feed (`docs/activity`, `docs/recent`). The server can answer an empty page with a cursor when
 * the reader may see none of the newest events it looked at; then the next pages are read too, up to
 * `FEED_FOLLOW_UPS`, until one has rows or the cursor ends. The result is the first page with rows, or the last one
 * read: empty with `nextCursor: null` means the list has ended, empty with a cursor means only older entries are left.
 */
export async function readFilled<T>(read: (cursor: string | undefined) => Promise<DocFeedPage<T>>, cursor?: string): Promise<DocFeedPage<T>> {
  let page = await read(cursor)
  for (let more = 0; more < FEED_FOLLOW_UPS && page.items.length === 0 && page.nextCursor; more++) page = await read(page.nextCursor)
  return page
}
