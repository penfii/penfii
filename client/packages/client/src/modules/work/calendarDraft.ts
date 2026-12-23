import type { CalendarDefinition, CalendarHoliday, CalendarInterval, CalendarWeekday } from '@penfii/contracts'
import { sameValue, type Clash, type Merge } from '../../app/useVersionedDraft'

export const DAYS: CalendarWeekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const FIELDS = ['from', 'to'] as const

/** The calendar form: what is saved, and the holiday that is typed and not yet added (never part of what the server holds). */
export type CalendarDraft = {
  zone: string
  week: Record<CalendarWeekday, CalendarInterval[]>
  holidays: CalendarHoliday[]
  pendingDate: string
  pendingName: string
}

export function draftFrom(zone: string, definition: CalendarDefinition): CalendarDraft {
  const week = Object.fromEntries(DAYS.map((day) => [day, (definition.week[day] ?? []).map((interval) => ({ ...interval }))])) as CalendarDraft['week']
  return { zone, week, holidays: definition.holidays.map((holiday) => ({ ...holiday })), pendingDate: '', pendingName: '' }
}

export function definitionFrom(draft: CalendarDraft): CalendarDefinition {
  const week: CalendarDefinition['week'] = {}
  for (const day of DAYS) if (draft.week[day].length > 0) week[day] = draft.week[day]
  return { version: 1, week, holidays: draft.holidays }
}

/** The holidays with the one of `date` named `name`, or without it when there is no name. */
export function withHoliday(holidays: CalendarHoliday[], date: string, name: string | undefined): CalendarHoliday[] {
  const others = holidays.filter((item) => item.date !== date)
  return name === undefined ? others : [...others, { date, name }].sort((a, b) => a.date.localeCompare(b.date))
}

const setDay = (draft: CalendarDraft, day: CalendarWeekday, intervals: CalendarInterval[]): CalendarDraft => ({ ...draft, week: { ...draft.week, [day]: intervals } })

/**
 * The person's calendar changes on top of the latest one. Times merge one by one while both sides kept the number of intervals of the day, else
 * the day is one item; holidays are paired by date, where "no holiday" is a value too.
 */
export const mergeCalendar: Merge<CalendarDraft> = (base, mine, latest) => {
  let merged: CalendarDraft = { ...latest, pendingDate: mine.pendingDate, pendingName: mine.pendingName }
  const both: Clash<CalendarDraft>[] = []
  /** Whether latest changed it too, to something else: the person is told. */
  const clashes = (was: unknown, typed: unknown, now: unknown) => !sameValue(now, was) && !sameValue(now, typed)

  if (mine.zone !== base.zone) {
    merged.zone = mine.zone
    if (clashes(base.zone, mine.zone, latest.zone)) both.push({ key: 'zone', take: (draft) => ({ ...draft, zone: latest.zone }) })
  }
  for (const day of DAYS) {
    const was = base.week[day]
    const typed = mine.week[day]
    const now = latest.week[day]
    if (sameValue(typed, was)) continue
    if (was.length !== typed.length || was.length !== now.length) {
      merged = setDay(merged, day, typed)
      if (clashes(was, typed, now)) both.push({ key: `day:${day}`, take: (draft) => setDay(draft, day, now) })
      continue
    }
    const intervals = now.map((interval) => ({ ...interval }))
    typed.forEach((interval, index) => {
      for (const field of FIELDS) {
        if (interval[field] === was[index]![field]) continue
        intervals[index]![field] = interval[field]
        const theirs = now[index]![field]
        if (clashes(was[index]![field], interval[field], theirs)) {
          both.push({ key: `day:${day}:${index}:${field}`, take: (draft) => setDay(draft, day, draft.week[day].map((item, at) => (at === index ? { ...item, [field]: theirs } : item))) })
        }
      }
    })
    merged = setDay(merged, day, intervals)
  }
  const named = (holidays: CalendarHoliday[], date: string) => holidays.find((item) => item.date === date)?.name
  for (const date of new Set([...base.holidays, ...mine.holidays].map((item) => item.date))) {
    const was = named(base.holidays, date)
    const typed = named(mine.holidays, date)
    if (typed === was) continue
    merged.holidays = withHoliday(merged.holidays, date, typed)
    const now = named(latest.holidays, date)
    if (clashes(was, typed, now)) both.push({ key: `holiday:${date}`, take: (draft) => ({ ...draft, holidays: withHoliday(draft.holidays, date, now) }) })
  }
  return { merged, both }
}
