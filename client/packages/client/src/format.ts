/** The words for morning and afternoon, taken from the app's language and never from the engine's own data (WebKit's has "AM"/"PM" for Korean). */
const DAY_PERIODS: Record<string, { am: string; pm: string }> = { ko: { am: '오전', pm: '오후' } }

/**
 * Every date or time the app shows is formatted here, in the language the person chose: the day period (AM/PM) is put in
 * that language when the engine's data lacks it, so one time reads the same in every browser.
 */
export function formatDate(locale: string, options: Intl.DateTimeFormatOptions, date: Date): string {
  const formatter = new Intl.DateTimeFormat(locale, options)
  const names = DAY_PERIODS[new Intl.Locale(locale).language]
  if (!names) return formatter.format(date)
  return formatter.formatToParts(date).map((part) => {
    if (part.type !== 'dayPeriod') return part.value
    return /^p/i.test(part.value) ? names.pm : /^a/i.test(part.value) ? names.am : part.value
  }).join('')
}

/** `YYYY-MM-DD` of an instant on this machine's clock: a UTC day is yesterday there until the offset has passed. */
export function localDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function formatStamp(iso: string, locale: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return formatDate(locale, { dateStyle: 'medium', timeStyle: 'short' }, date)
}

export function formatMessageTime(iso: string, locale: string, now = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  if (sameDay) return formatDate(locale, { timeStyle: 'short' }, date)
  if (date.getFullYear() === now.getFullYear()) {
    return formatDate(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }, date)
  }
  return formatStamp(iso, locale)
}

export function dayLabel(iso: string, locale: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(locale, { dateStyle: 'full' }).format(date)
}

/**
 * A Project's name for a list or select, with its Ticket key prefix when another Project in the list has the same name,
 * so two of them can be told apart (the @ rows do the same).
 */
export function projectLabel(project: { name: string; ticketPrefix?: string }, all: ReadonlyArray<{ name: string }>): string {
  const same = all.filter((item) => item.name.trim().toLowerCase() === project.name.trim().toLowerCase()).length > 1
  return same && project.ticketPrefix ? `${project.name} (${project.ticketPrefix})` : project.name
}
