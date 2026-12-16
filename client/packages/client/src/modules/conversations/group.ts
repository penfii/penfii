import { formatDate } from '../../format'

/** The clock minute of a message in the viewer's own zone, `HH:mm`: the key that groups messages, never shown. */
function clockMinute(iso: string): string | null {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** The minute shown on a message: the same form as every other time of day (the sidebar's, the Inbox's), in the person's language. */
export function displayedMinute(iso: string, locale: string): string | null {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return formatDate(locale, { timeStyle: 'short' }, date)
}

function minuteKey(iso: string): string | null {
  const date = new Date(iso)
  const minute = clockMinute(iso)
  if (!minute || Number.isNaN(date.getTime())) return null
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()} ${minute}`
}

/** Same sender and the same displayed minute stay in one group. */
export function continuesGroup(
  previous: { authorId: string; createdAt: string } | undefined,
  current: { authorId: string; createdAt: string },
): boolean {
  if (!previous || previous.authorId !== current.authorId) return false
  const earlier = minuteKey(previous.createdAt)
  const later = minuteKey(current.createdAt)
  return earlier != null && earlier === later
}
