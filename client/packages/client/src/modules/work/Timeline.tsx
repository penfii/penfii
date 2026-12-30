import { useProjectLive } from './live'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import type { Sprint } from '@penfii/contracts'
import { Link, useSearchParams } from 'react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { queryKeys } from '../../data/queryKeys'
import { queries } from '../../data/queries'
import { axisLabelDays, buildAxis, dayAtX, edgePath, fitDayWidth, ganttRows, nonWorkingSpans, planBar, planConflict, planConflicts, resizeDuration, scheduleBody, shiftStart, unplannedReason, workDayMinutes, type GanttRow } from './ganttModel'
import { useTicketPanel } from './panelParam'
import { useNow } from '../../ui/useNow'
import { useChartScale } from '../../ui/chartScale'
import { tipPlace } from './dragTip'
import { formatMinutes } from './planValues'
import { errorCode } from './ticketModel'
import { browserZone, formatZoned, localInputToInstant } from './zonedTime'
import { CalendarView } from './CalendarView'
import { useUrlText } from '../../app/useUrlText'
import { addDays, dayInZone, filterItems, isDay, isMonth, middleOf, type Day, type Filters } from './calendarModel'
import { refreshOwn } from '../../data/ownWrites'
import { lostRead } from '../../ui/QueryError'
import { CAP_ONE_LIST, cut, useRenderCaps } from './renderCap'
import { PinnedHead, ShowMore } from './CapEnd'
import { useScrollMemory } from './useScrollMemory'
import { noAnswer } from '../../ui/lostAnswer'

const ROW_FINE = 30
/** A finger needs more room than a pointer: rows are taller where the pointer is coarse. */
const ROW_TOUCH = 40
/** The chart's own sizes at the default text size; the text size multiplies them (`useChartScale`). */
const HEAD_FINE = 34
/** How long after we move the chart ourselves its scroll still counts as ours. */
const QUIET_MS = 1200

/** What the marks of the chart mean; only the ones this chart can show are listed. */
function Legend({ calendar, conflicts }: { calendar: boolean; conflicts: boolean }) {
  const { t } = useI18n()
  const items: Array<[string, string]> = [
    ['plan', t('legend.plan')],
    ['summary', t('legend.summary')],
    ['milestone', t('legend.milestone')],
    ['dependency', t('legend.dependency')],
  ]
  if (conflicts) items.push(['conflict', t('legend.conflict')])
  items.push(['today', t('legend.today')])
  if (calendar) items.push(['off', t('legend.off')])
  return (
    <ul className="gantt-legend" aria-label={t('legend.title')}>
      {items.map(([kind, label]) => (
        <li key={kind}>
          <span className={`swatch swatch-${kind}`} aria-hidden="true" />
          {label}
        </li>
      ))}
    </ul>
  )
}

/**
 * The Timeline of a Project: the Gantt (a Ticket's plan as bars on a day axis in the work calendar's zone, the blocking
 * dependencies as arrows, an unplanned list) or the month calendar (due dates, and plans when asked). Which one is shown, the
 * month and the shared filters are the person's own way of looking: they are kept in the address (replacing, so Back is not
 * filled with them) and never change anything shared.
 */
export function TimelinePage(props: Parameters<typeof TimelinePageBody>[0]) {
  // The views' texts are a catalog part (`timeline`): nothing is drawn until they are in.
  return <CatalogPart name="timeline"><TimelinePageBody {...props} /></CatalogPart>
}

function TimelinePageBody({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const mode = params.get('mode') === 'calendar' ? 'calendar' : 'gantt'
  // The day both views share. `month=YYYY-MM` links (the first version of the calendar) mean that month's 15th.
  const dateParam = params.get('date')
  const monthParam = params.get('month')
  const date: Day | null = isDay(dateParam) ? dateParam : isMonth(monthParam) ? middleOf(monthParam) : null
  const plan = params.get('plan') === '1'
  const hideDone = params.get('done') === 'hide'
  const text = params.get('q') ?? ''
  const filters = useMemo<Filters>(() => ({ hideDone, text }), [hideDone, text])
  const search = useUrlText(text, (q) => update({ q }))
  const update = (patch: Record<string, string | null>) =>
    setParams((current) => {
      const next = new URLSearchParams(current)
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === '') next.delete(key)
        else next.set(key, value)
      }
      return next
    }, { replace: true })
  // An old `month` link is rewritten into the form the page itself writes, so Back and a shared link carry one kind of address.
  useEffect(() => {
    if (monthParam === null) return
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.delete('month')
      if (!isDay(next.get('date')) && isMonth(monthParam)) next.set('date', middleOf(monthParam))
      return next
    }, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthParam])
  return (
    <section className="timeline" aria-label={t('timeline.title')}>
      <header className="timeline-head timeline-top">
        <h2>{t('timeline.title')}</h2>
        <div className="kind-switch" role="radiogroup" aria-label={t('timeline.mode')}>
          {(['gantt', 'calendar'] as const).map((value) => (
            <label key={value} className={mode === value ? 'is-selected' : undefined}>
              <input type="radio" name="timeline-mode" value={value} checked={mode === value} onChange={() => update({ mode: value === 'calendar' ? 'calendar' : null })} />
              {t(`timeline.mode.${value}`)}
            </label>
          ))}
        </div>
        <div className="timeline-filters" role="group" aria-label={t('timeline.filters')}>
          <input type="search" className="view-search" aria-label={t('timeline.filter.text')} placeholder={t('timeline.filter.text')} {...search} />
          <label className="switch-line">
            <input type="checkbox" checked={hideDone} onChange={(event) => update({ done: event.target.checked ? 'hide' : null })} />
            <span>{t('timeline.filter.hideDone')}</span>
          </label>
        </div>
      </header>
      {mode === 'calendar' ? (
        <CalendarView workspaceId={workspaceId} projectId={projectId} filters={filters} state={{ date, plan }} onState={(patch) => update({ ...('date' in patch ? { date: patch.date ?? null } : {}), ...('plan' in patch ? { plan: patch.plan ? '1' : null } : {}) })} />
      ) : (
        <GanttView workspaceId={workspaceId} projectId={projectId} filters={filters} date={date} onDate={(next) => update({ date: next })} />
      )}
    </section>
  )
}

function GanttView({ workspaceId, projectId, filters, date, onDate }: { workspaceId: string; projectId: string; filters: Filters; date: Day | null; onDate: (day: Day | null) => void }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const { open: openPanel, selectedId } = useTicketPanel()
  // State, not a ref: the row it was opened from stays drawn past the limit, so the focus has somewhere to go back to.
  const [opener, setOpener] = useState<string | null>(null)
  const previousPanel = useRef<string | null>(null)
  const scrolled = useRef(false)
  const [openedOn] = useState(date)
  // The day in the middle of the chart, when the chart was last moved by us rather than the person, and the settle timer.
  const centre = useRef<Day | null>(null)
  const quiet = useRef(0)
  const settle = useRef(0)
  const today = useNow()
  const [coarse] = useState(() => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)
  // Rows, the axis head, bars and the places of labels follow the reader's text size (the root font size), so nothing overflows
  // its row at 200 % text and the axis text (rem) keeps its room; 1 at the default size.
  const S = useChartScale()
  const ROW = Math.round((coarse ? ROW_TOUCH : ROW_FINE) * S)
  const HEAD = Math.round(HEAD_FINE * S)
  const scrollRef = useRef<HTMLDivElement>(null)
  const schedule = useQuery(queries.projectSchedule(projectId))
  useProjectLive(projectId)
  const calendar = useQuery(queries.projectCalendar(projectId))
  const [scale, setScale] = useState<'day' | 'week' | 'month' | 'fit'>('week')
  const planning = useQuery(queries.projectPlanning(projectId))
  // The chart's own width, for the fitted view (PFI-091 #7): the plan fits the room the chart has, not the screen.
  const [chartWidth, setChartWidth] = useState(0)
  const [live, setLive] = useState('')
  // A bar being dragged: body moves the start, the right handle changes the duration, in whole days.
  const [drag, setDrag] = useState<{ id: string; kind: 'move' | 'resize'; startX: number; days: number; moved: boolean } | null>(null)
  // The click a browser sends after a drag arrives when `drag` is already cleared, so it is remembered here (PFI-258).
  const dragged = useRef(false)

  const data = schedule.data
  const zone = data?.calendar?.timeZone ?? browserZone()
  const rows = useMemo(() => {
    const items = filterItems(data?.items ?? [], filters)
    // With more lines than are first drawn, those with a bar come before those without (PFI-326).
    return ganttRows(items, items.length > CAP_ONE_LIST)
  }, [data?.items, filters])
  const dayMinutes = workDayMinutes(calendar.data?.calendar?.definition)

  // Only the first lines are drawn (PFI-326): the axis, the counts and the notes are still worked out from all of them.
  const caps = useRenderCaps('timeline', JSON.stringify([filters.text, filters.hideDone]))
  const ids = useMemo(() => rows.map((row) => row.item.ticket.id), [rows])
  const { shown, pinned } = cut(ids, caps.capOf('rows', CAP_ONE_LIST), [selectedId, caps.focused, opener])
  const lines = useMemo(() => {
    const first = rows.slice(0, shown)
    return pinned === null ? first : [...first, rows[pinned]]
  }, [rows, shown, pinned])
  const capped = lines.length < rows.length
  // Back and a reload find the page where it was left; the page around this view is what scrolls.
  const scrollMemory = useScrollMemory('timeline')
  const pageRef = useCallback((element: HTMLElement | null) => scrollMemory(element?.closest<HTMLElement>('.page-scroll') ?? null), [scrollMemory])

  // A link that opens a Ticket shows its line too, once. Not where Back or a reload has put the page somewhere: that
  // place stays. (The router calls a fresh load "Back" as well, so the place is what tells them apart.)
  const [linked] = useState(() => selectedId)
  const revealed = useRef(false)
  useEffect(() => {
    if (revealed.current || !linked || !document.querySelector(`[data-gantt-label="${linked}"]`)) return
    // A frame later: the remembered place has been put back by then.
    const frame = requestAnimationFrame(() => {
      revealed.current = true
      const label = document.querySelector<HTMLElement>(`[data-gantt-label="${linked}"]`)
      // At the lower edge: "Show more" below the chart stays out of view, and so does not move the line by drawing more.
      if (label && !label.closest('.page-scroll')?.scrollTop) label.scrollIntoView?.({ block: 'end' })
    })
    return () => cancelAnimationFrame(frame)
  })

  const unplannedList = useRef<HTMLUListElement>(null)
  const unplannedFocus = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (unplannedFocus.current === null) return
    const row = unplannedList.current?.children[unplannedFocus.current]
    if (!row) return
    unplannedFocus.current = null
    row.querySelector<HTMLElement>('.list-row-open')?.focus()
  })

  // What is planned: bars, Sprints and Milestones. The fitted view shows exactly this.
  const planned = useMemo(() => {
    const dates: string[] = []
    for (const row of rows) {
      const bar = planBar(row.item)
      if (bar) dates.push(bar.start.toISOString(), bar.end.toISOString())
    }
    for (const sprint of planning.data?.sprints ?? []) dates.push(`${sprint.startsOn}T00:00:00Z`, `${sprint.endsOn}T00:00:00Z`)
    for (const milestone of planning.data?.milestones ?? []) if (milestone.targetOn && milestone.state !== 'CANCELED') dates.push(`${milestone.targetOn}T00:00:00Z`)
    return dates
  }, [rows, planning.data])
  const plannedFrom = planned.length > 0 ? planned.reduce((first, date) => (date < first ? date : first)) : null
  const dayWidth = scale === 'fit' ? fitDayWidth(planned, chartWidth) : scale === 'day' ? 36 : scale === 'month' ? 8 : 16

  const axis = useMemo(() => {
    const dates: string[] = [...planned]
    dates.push(new Date(today).toISOString())
    // The day the chart was opened on is always on the axis, even a month with nothing planned in it, so there is somewhere to
    // scroll to, with half a screen of days either side so it can sit in the middle. It is the day from the address at the time
    // the chart opened, not the live one: the shared day follows the person's scrolling, and an axis that grew with it would
    // shift under their hands.
    const pad = Math.ceil((scrollRef.current?.clientWidth || 1000) / dayWidth / 2) + 3
    for (const day of openedOn ? [addDays(openedOn, -pad), openedOn, addDays(openedOn, pad)] : []) {
      const instant = localInputToInstant(`${day}T12:00`, zone)
      if (instant) dates.push(instant)
    }
    return buildAxis(dates, zone, dayWidth)
  }, [planned, zone, dayWidth, today, openedOn])
  const labelDays = useMemo(() => (axis ? axisLabelDays(axis, scale) : new Set<number>()), [axis, scale])

  /** Opens the Ticket and remembers where from, so closing the panel puts the focus back there. */
  function open(ticketId: string) {
    setOpener(ticketId)
    openPanel(ticketId)
  }

  useEffect(() => {
    if (previousPanel.current && !selectedId && opener) {
      const id = opener
      const target = document.querySelector<HTMLElement | SVGElement>(`[data-gantt-bar="${id}"]`) ?? document.querySelector<HTMLElement>(`[data-gantt-label="${id}"]`)
      target?.focus()
    }
    previousPanel.current = selectedId
  }, [selectedId, opener])

  /** Moves the chart ourselves: the scroll event that follows is not the person moving it, so it must not rewrite the shared day. */
  function scrollChartTo(left: number) {
    const box = scrollRef.current
    if (!box) return
    const target = Math.max(0, left)
    // Nothing moves, nothing will be heard: do not leave the flag up for the person's next scroll.
    if (Math.abs(box.scrollLeft - target) > 1) quiet.current = Date.now()
    box.scrollLeft = target
  }

  /** Puts a day in the middle of the chart. */
  function showDay(day: Day) {
    const box = scrollRef.current
    const at = axis && localInputToInstant(`${day}T12:00`, zone)
    if (!box || !axis || !at) return
    scrollChartTo(axis.x(at) - box.clientWidth / 2)
  }

  // The first view starts at the shared day (the middle of the month the calendar was on), else at today, as before.
  useEffect(() => {
    if (scrolled.current || !axis || !scrollRef.current) return
    scrolled.current = true
    if (date) showDay(date)
    else scrollChartTo(axis.x(today) - 48)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axis, schedule.isSuccess, today])

  // Another zoom keeps the day that was in the middle, not the pixel that was; the fitted view starts at the plan's first day.
  const lastWidth = useRef(dayWidth)
  useEffect(() => {
    if (lastWidth.current === dayWidth) return
    lastWidth.current = dayWidth
    if (scale === 'fit' && axis && plannedFrom) scrollChartTo(axis.x(plannedFrom) - axis.dayWidth)
    else if (centre.current) showDay(centre.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayWidth, axis])

  // While the plan is fitted, the chart's width is followed: a narrower window or a ticket panel beside it refits.
  useEffect(() => {
    if (scale !== 'fit') return
    const measure = () => setChartWidth(scrollRef.current?.clientWidth ?? 0)
    measure()
    window.addEventListener('resize', measure)
    const box = scrollRef.current
    const observer = box && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    if (box) observer?.observe(box)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [scale])

  /**
   * Pans the chart with the mouse: a press on the background (not on a bar, which moves the bar) and a drag scroll it
   * sideways. Touch and trackpads already pan by scrolling.
   */
  function beginPan(event: ReactPointerEvent<HTMLDivElement>) {
    const box = scrollRef.current
    if (!box || event.pointerType !== 'mouse' || event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('[data-gantt-bar]')) return
    const startX = event.clientX
    const startLeft = box.scrollLeft
    let moved = false
    const move = (pointer: PointerEvent) => {
      if (pointer.pointerId !== event.pointerId) return
      if (!moved && Math.abs(pointer.clientX - startX) < 3) return
      moved = true
      box.classList.add('is-panning')
      box.scrollLeft = startLeft - (pointer.clientX - startX)
    }
    const end = (pointer: PointerEvent) => {
      if (pointer.pointerId !== event.pointerId) return
      box.classList.remove('is-panning')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  /** Once the chart has stopped moving, the day in its middle becomes the shared day (replacing the address, not adding to it). */
  function onChartScroll() {
    window.clearTimeout(settle.current)
    settle.current = window.setTimeout(() => {
      const box = scrollRef.current
      if (!box || !axis) return
      const day = dayAtX(axis, box.scrollLeft + box.clientWidth / 2)
      if (!day) return
      centre.current = day
      // Our own move (it takes a moment to settle, smooth scrolling included) is not the person choosing a day; a flag that
      // outlives any such move was never followed by a scroll and is dropped.
      if (quiet.current && Date.now() - quiet.current < QUIET_MS) {
        quiet.current = 0
        return
      }
      quiet.current = 0
      if (day !== date) onDate(day)
    }, 200)
  }
  useEffect(() => () => window.clearTimeout(settle.current), [])

  if (schedule.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(schedule) || !data) {
    return (
      <div className="timeline-error" role="alert">
        <p className="board-error">{t('timeline.loadError')}</p>
        <Button type="button" variant="secondary" onClick={() => void schedule.refetch()}>{t('timeline.retry')}</Button>
      </div>
    )
  }

  async function refresh() {
    await refreshOwn(queryClient, [queryKeys.projectSchedule(projectId)])
  }

  async function change(row: GanttRow, kind: 'move' | 'resize', direction: number) {
    const current = row.item.schedule
    const ticket = row.item.ticket
    if (!data?.canEdit) {
      setLive(t('timeline.readOnly'))
      return
    }
    if (!current) return
    const next = kind === 'move' ? shiftStart(current, direction, zone) : resizeDuration(current, direction, dayMinutes)
    if (!next) return
    try {
      await api.updateTicket(ticket.id, { expectedRevision: row.item.revisionNo, schedule: scheduleBody(next) }, newIdempotencyKey())
      await refresh()
      const labels = { hour: t('work.schedule.hourShort'), minute: t('work.schedule.minuteShort') }
      setLive(
        kind === 'move'
          ? t('timeline.moved', { key: ticket.key, start: next.plannedStartAt ? formatZoned(next.plannedStartAt, zone, locale) : '' })
          : t('timeline.resized', { key: ticket.key, duration: formatMinutes(next.durationMinutes ?? 0, labels) }),
      )
    } catch (cause) {
      const code = errorCode(cause)
      setLive(code === 'version_conflict' ? t('timeline.conflict') : code === 'validation' ? t('timeline.invalid') : t(noAnswer(cause) ? 'lost.done' : 'timeline.saveError'))
      await refresh()
    }
  }

  function onBarKey(event: KeyboardEvent<SVGGElement>, row: GanttRow) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      open(row.item.ticket.id)
      return
    }
    if (!event.altKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    event.preventDefault()
    void change(row, event.shiftKey ? 'resize' : 'move', event.key === 'ArrowRight' ? 1 : -1)
  }

  function beginDrag(event: ReactPointerEvent<SVGElement>, row: GanttRow, kind: 'move' | 'resize') {
    if (!data?.canEdit || !row.item.schedule || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    event.stopPropagation()
    setDrag({ id: row.item.ticket.id, kind, startX: event.clientX, days: 0, moved: false })
  }

  function moveDrag(event: ReactPointerEvent<SVGElement>, row: GanttRow) {
    if (!drag || drag.id !== row.item.ticket.id || !axis) return
    const raw = Math.round((event.clientX - drag.startX) / axis.dayWidth)
    let days = raw
    // A start never comes to rest on a day off: keep going the way the pointer moves until a working day.
    const current = row.item.schedule
    if (drag.kind === 'move' && current?.plannedStartAt && off.length > 0) {
      const base = shiftStart(current, 0, zone)
      for (let guard = 0; guard < 14 && base; guard += 1) {
        const target = shiftStart(current, days, zone)
        const x = target?.plannedStartAt ? axis.x(target.plannedStartAt) : null
        if (x === null || !off.some((span) => x >= span.x && x < span.x + span.width) || raw === 0) break
        days += raw > 0 ? 1 : -1
      }
    }
    const moved = drag.moved || Math.abs(event.clientX - drag.startX) > 3
    if (moved) dragged.current = true
    if (days !== drag.days || moved !== drag.moved) setDrag({ ...drag, days, moved })
  }

  function endDrag(event: ReactPointerEvent<SVGElement>, row: GanttRow) {
    if (!drag || drag.id !== row.item.ticket.id) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    const finished = drag
    setDrag(null)
    if (finished.moved && finished.days !== 0) void change(row, finished.kind, finished.days)
  }

  const labels = { hour: t('work.schedule.hourShort'), minute: t('work.schedule.minuteShort') }
  const index = new Map(rows.map((row, at) => [row.item.ticket.id, at]))
  const drawnAt = new Map(lines.map((row, at) => [row.item.ticket.id, at]))
  /** The place of a line in the whole list, said only when some are not drawn. */
  const place = (id: string) => (capped ? { 'aria-posinset': (index.get(id) ?? 0) + 1, 'aria-setsize': rows.length } : {})
  const unplanned = rows.map((row) => ({ row, reason: unplannedReason(row.item, data.calendar !== null) })).filter((entry) => entry.reason !== null)
  const height = HEAD + lines.length * ROW + 8
  const drawn = rows.some((row) => planBar(row.item))
  const conflicts = planConflicts(data.edges, rows)
  const off = axis ? nonWorkingSpans(axis, calendar.data?.calendar?.definition) : []
  const keyOf = (id: string) => rows[index.get(id) ?? -1]?.item.ticket.key ?? ''
  const ticketOf = (id: string) => rows[index.get(id) ?? -1]?.item.ticket
  const unplannedCap = caps.capOf('unplanned', CAP_ONE_LIST)

  /** Brings today back into view; the first visit already starts there. */
  function goToday() {
    const box = scrollRef.current
    if (!box || !axis) return
    const left = Math.max(0, axis.x(today) - 48)
    if (Math.abs(box.scrollLeft - left) > 1) quiet.current = Date.now()
    onDate(null)
    if (typeof box.scrollTo === 'function') box.scrollTo({ left, behavior: typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    else box.scrollLeft = left
  }

  return (
    <div className="gantt-view" ref={pageRef} onFocus={caps.onFocus}>
      <div className="timeline-head gantt-tools">
        <div className="kind-switch" role="radiogroup" aria-label={t('timeline.scale')}>
          {(['day', 'week', 'month', 'fit'] as const).map((value) => (
            <label key={value} className={scale === value ? 'is-selected' : undefined}>
              <input type="radio" name="timeline-scale" value={value} checked={scale === value} onChange={() => setScale(value)} />
              {t(`timeline.scale.${value}`)}
            </label>
          ))}
        </div>
        <div className="timeline-head-aside">
          {rows.length > 0 && axis ? <Button type="button" variant="secondary" onClick={goToday}>{t('timeline.goToday')}</Button> : null}
          {data.calendar ? (
            <small className="hint">{t('timeline.calendar.zone', { zone })}</small>
          ) : (
            <p className="hint" role="note">
              {t('timeline.calendar.none')}{' '}
              {calendar.data?.canManage ? <Link to={`/w/${workspaceId}/projects/${projectId}/settings`}>{t('timeline.calendar.create')}</Link> : null}
            </p>
          )}
        </div>
      </div>

      <SprintPeriods sprints={planning.data?.sprints ?? []} />
      {rows.length === 0 ? <p className="hint">{t('gantt.empty.none')}</p> : !drawn ? <p className="hint">{t('gantt.empty.noPlan')}</p> : null}
      {!data.canEdit ? <p className="board-note" role="note">{t('timeline.readOnly')}</p> : null}
      {conflicts.length > 0 ? (
        <div className="board-note conflict-note" role="note">
          <p>{t('timeline.planConflict', { count: conflicts.length })}</p>
          <ul className="conflict-list">
            {conflicts.map((edge) => {
              const before = ticketOf(edge.predecessorId)
              const after = ticketOf(edge.successorId)
              return (
                <li key={edge.id}>
                  <button type="button" className="table-open" title={before?.title} aria-label={t('work.board.openTicket', { key: keyOf(edge.predecessorId) })} onClick={() => open(edge.predecessorId)}>
                    <small className="ticket-key">{keyOf(edge.predecessorId)}</small> {before?.title}
                  </button>
                  <span aria-hidden="true"> → </span>
                  <button type="button" className="table-open" title={after?.title} aria-label={t('work.board.openTicket', { key: keyOf(edge.successorId) })} onClick={() => open(edge.successorId)}>
                    <small className="ticket-key">{keyOf(edge.successorId)}</small> {after?.title}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      <p className="timeline-live hint" role="status" aria-live="polite">{live}</p>

      {rows.length > 0 && axis ? (
        <>
          <div className="gantt" role="group" aria-label={t('timeline.chart')}>
            <ul className="gantt-labels" aria-label={t('timeline.list')} style={{ paddingTop: HEAD }}>
              {lines.map((row, at) => {
                const ticket = row.item.ticket
                return (
                  <li key={ticket.id} data-ticket-id={ticket.id} {...place(ticket.id)} style={{ height: ROW, paddingLeft: `calc(var(--gantt-inset, 8px) + ${String(row.depth * 14)}px)` }} className={`gantt-label state-${row.item.statusCategory.toLowerCase()}${at >= shown ? ' is-apart' : ''}`}>
                    <button type="button" className="table-open" data-gantt-label={ticket.id} title={ticket.title} aria-label={t('work.board.openTicket', { key: ticket.key })} onClick={() => open(ticket.id)}>
                      <small className="ticket-key">{ticket.key}</small> <span className="gantt-title">{ticket.title}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
            <div className="gantt-scroll" ref={scrollRef} role="region" tabIndex={0} aria-label={t('timeline.chart.scroll')} onScroll={onChartScroll} onPointerDown={beginPan}>
              <svg width={axis.width} height={height} viewBox={`0 0 ${String(axis.width)} ${String(height)}`} className="gantt-svg">
                <defs>
                  <marker id="gantt-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                    <path d="M0,0 L8,4 L0,8 z" className="arrow-head" />
                  </marker>
                </defs>
                {off.map((span) => (
                  <rect key={span.x} x={span.x} y={HEAD - 6 * S} width={span.width} height={height - HEAD + 6 * S} className={span.holiday ? 'nonworking holiday' : 'nonworking'}>
                    <title>{span.name ? t('timeline.holiday', { name: span.name }) : t('timeline.offDay')}</title>
                  </rect>
                ))}
                {(planning.data?.sprints ?? []).map((sprint) => {
                  const start = axis.x(`${sprint.startsOn}T00:00:00Z`)
                  const end = axis.x(`${sprint.endsOn}T00:00:00Z`) + axis.dayWidth
                  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
                  return <rect key={sprint.id} className={`sprint-band state-${sprint.state.toLowerCase()}`} x={Math.min(start, end)} y={2 * S} width={Math.max(Math.abs(end - start), 2)} height={8 * S}><title>{t('timeline.sprintBand', { name: sprint.name })}</title></rect>
                })}
                {(planning.data?.milestones ?? []).filter((milestone) => milestone.targetOn && milestone.state !== 'CANCELED').map((milestone) => {
                  const x = axis.x(`${milestone.targetOn}T00:00:00Z`)
                  if (!Number.isFinite(x)) return null
                  return (
                    <g key={milestone.id}>
                      <line x1={x} x2={x} y1={12 * S} y2={height} className={`milestone-line state-${milestone.state.toLowerCase()}`} />
                      <title>{t('timeline.milestoneLine', { name: milestone.name })}</title>
                    </g>
                  )
                })}
                {axis.days.map((day, at) => {
                  const showLabel = labelDays.has(at)
                  return (
                  <g key={day.label}>
                    <line x1={day.x} x2={day.x} y1={HEAD - 6 * S} y2={height} className="grid" />
                    {showLabel ? <text x={day.x + 3 * S} y={HEAD - 9 * S} className="axis-label">{day.label.slice(5)}</text> : null}
                  </g>
                  )
                })}
                {today >= axis.from && today <= axis.to ? (
                  <g>
                    <line x1={axis.x(today)} x2={axis.x(today)} y1={HEAD - 6 * S} y2={height} className="today" />
                    <text x={axis.x(today) + 3 * S} y={10 * S} className="axis-label today-label">{t('timeline.today')}</text>
                  </g>
                ) : null}
                {data.edges.map((edge) => {
                  const from = drawnAt.get(edge.predecessorId)
                  const to = drawnAt.get(edge.successorId)
                  if (from === undefined || to === undefined) return null
                  const a = planBar(lines[from].item)
                  const b = planBar(lines[to].item)
                  if (!a || !b) return null
                  const canceled = edge.predecessorCategory === 'CANCELED' && !edge.waived
                  const conflict = planConflict(edge, rows)
                  const names = { from: lines[from].item.ticket.key, to: lines[to].item.ticket.key }
                  return (
                    <path
                      key={edge.id}
                      d={edgePath(axis.x(a.end), HEAD + from * ROW + ROW / 2, axis.x(b.start), HEAD + to * ROW + ROW / 2, ROW)}
                      className={['edge', canceled ? 'canceled' : '', conflict ? 'conflict' : '', edge.waived ? 'waived' : ''].filter(Boolean).join(' ')}
                      markerEnd="url(#gantt-arrow)"
                      fill="none"
                    >
                      <title>{canceled ? t('timeline.edge.canceled') : conflict ? t('timeline.edge.planConflict', names) : t('timeline.edge', names)}</title>
                    </path>
                  )
                })}
                {lines.map((row, at) => {
                  const bar = planBar(row.item)
                  const y = HEAD + at * ROW + (ROW - ROW_FINE * S) / 2
                  const ticket = row.item.ticket
                  return (
                    <g key={ticket.id} data-ticket-id={ticket.id}>
                      {bar ? (
                        <g
                          tabIndex={0}
                          role="button"
                          data-gantt-bar={ticket.id}
                          className={['bar', row.hasChildren ? 'summary' : '', `state-${row.item.statusCategory.toLowerCase()}`].filter(Boolean).join(' ')}
                          aria-label={
                            bar.milestone
                              ? t('timeline.barNode', { key: ticket.key, title: ticket.title, start: formatZoned(bar.start.toISOString(), zone, locale) })
                              : t('timeline.bar', { key: ticket.key, title: ticket.title, start: formatZoned(bar.start.toISOString(), zone, locale), end: formatZoned(bar.end.toISOString(), zone, locale) })
                          }
                          onKeyDown={(event) => onBarKey(event, row)}
                          onClick={() => {
                            if (!dragged.current) open(ticket.id)
                            dragged.current = false
                          }}
                          onPointerDownCapture={() => { dragged.current = false }}
                          onPointerDown={(event) => { if (!row.hasChildren) beginDrag(event, row, 'move') }}
                          onPointerMove={(event) => moveDrag(event, row)}
                          onPointerUp={(event) => endDrag(event, row)}
                          onPointerCancel={() => setDrag(null)}
                          transform={drag?.id === ticket.id && drag.kind === 'move' ? `translate(${String(drag.days * axis.dayWidth)} 0)` : undefined}
                        >
                          <rect className="hit" x={axis.x(bar.start) - 8} y={HEAD + at * ROW} width={Math.max(axis.x(bar.end) - axis.x(bar.start), 4) + 16} height={ROW} />
                          {bar.milestone ? (
                            <polygon points={`${String(axis.x(bar.start))},${String(y + 7 * S)} ${String(axis.x(bar.start) + 7 * S)},${String(y + 14 * S)} ${String(axis.x(bar.start))},${String(y + 21 * S)} ${String(axis.x(bar.start) - 7 * S)},${String(y + 14 * S)}`} />
                          ) : (
                            <rect x={axis.x(bar.start)} y={y + (row.hasChildren ? 10 : 6) * S} width={Math.max(axis.x(bar.end) - axis.x(bar.start), 4)} height={(row.hasChildren ? 6 : 14) * S} rx={3 * S} />
                          )}
                          {!bar.milestone && !row.hasChildren && data.canEdit && row.item.schedule?.durationMinutes != null ? (
                            <rect
                              className="bar-handle"
                              x={axis.x(bar.end) - 4 * S + (drag?.id === ticket.id && drag.kind === 'resize' ? drag.days * axis.dayWidth : 0)}
                              y={y + 6 * S}
                              width={8 * S}
                              height={14 * S}
                              onPointerDown={(event) => beginDrag(event, row, 'resize')}
                            />
                          ) : null}
                          {drag?.id === ticket.id && drag.moved && drag.days !== 0 ? (() => {
                            const tip = drag.kind === 'move'
                              ? formatZoned(shiftStart(row.item.schedule ?? { plannedStartAt: null, durationMinutes: null, isScheduleMilestone: false }, drag.days, zone)?.plannedStartAt ?? bar.start.toISOString(), zone, locale)
                              : formatMinutes(Math.max(1, (row.item.schedule?.durationMinutes ?? 0) + drag.days * dayMinutes), labels)
                            // The tip is on the right of the bar; where the chart ends before the text does, it goes to the left of the bar.
                            const shift = drag.days * axis.dayWidth
                            const place = tipPlace({ start: axis.x(bar.start), end: axis.x(bar.end), shift, resize: drag.kind === 'resize', chartWidth: axis.width, text: tip, scale: S })
                            return (
                              <text className="drag-tip" textAnchor={place.anchor} x={place.x} y={y + 18 * S}>
                                {tip}
                              </text>
                            )
                          })() : null}
                        </g>
                      ) : null}
                    </g>
                  )
                })}
              </svg>
            </div>
          </div>
          {shown < rows.length ? <ShowMore shown={shown} total={rows.length} onMore={() => caps.more('rows', CAP_ONE_LIST, ids)} onSeen={() => caps.grow('rows', CAP_ONE_LIST)} /> : null}
          {pinned !== null ? <PinnedHead at={pinned} total={rows.length} onUpTo={() => caps.upTo('rows', CAP_ONE_LIST, ids, pinned)} /> : null}
          <Legend calendar={off.length > 0} conflicts={conflicts.length > 0} />
          <small className="hint">{t('timeline.hint', { day: formatMinutes(dayMinutes, labels) })}</small>
        </>
      ) : null}
      {data.nextCursor ? <p className="hint" role="note">{t('timeline.more', { count: data.items.length })}</p> : null}

      <section className="timeline-unplanned" aria-label={t('timeline.unplanned')}>
        <h3>{t('timeline.unplanned')}</h3>
        {unplanned.length === 0 ? <p className="hint">{t('timeline.unplanned.empty')}</p> : (
          <ul className="list-rows" ref={unplannedList}>
            {unplanned.slice(0, unplannedCap).map(({ row, reason }, at) => (
              <li key={row.item.ticket.id} className="list-row" {...(unplanned.length > unplannedCap ? { 'aria-posinset': at + 1, 'aria-setsize': unplanned.length } : {})}>
                <button type="button" className="list-row-open" aria-label={t('work.board.openTicket', { key: row.item.ticket.key })} onClick={() => open(row.item.ticket.id)}>
                  <small className="ticket-key">{row.item.ticket.key}</small>
                  <strong className="list-row-title">{row.item.ticket.title}</strong>
                </button>
                <span className="list-row-meta">
                  <span className="where-chip">{reason ? t(`timeline.unplanned.${reason}`) : ''}</span>
                  {data.canEdit ? <Button type="button" variant="ghost" onClick={() => open(row.item.ticket.id)}>{t('timeline.unplanned.edit')}</Button> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        {unplanned.length > unplannedCap ? (
          <ShowMore
            shown={unplannedCap}
            total={unplanned.length}
            onMore={() => {
              unplannedFocus.current = unplannedCap
              caps.grow('unplanned', CAP_ONE_LIST)
            }}
            onSeen={() => caps.grow('unplanned', CAP_ONE_LIST)}
          />
        ) : null}
      </section>

      <details className="timeline-table">
        <summary>{t('timeline.table')}</summary>
        <div className="table-scroll" role="region" tabIndex={0} aria-label={t('timeline.table')}>
          <table className="record-table report-table" aria-rowcount={capped ? rows.length + 1 : undefined}>
            <thead>
              <tr aria-rowindex={capped ? 1 : undefined}>
                <th scope="col">{t('timeline.col.ticket')}</th>
                <th scope="col">{t('timeline.col.assignee')}</th>
                <th scope="col">{t('timeline.col.start')}</th>
                <th scope="col">{t('timeline.col.duration')}</th>
                <th scope="col">{t('timeline.col.end')}</th>
                <th scope="col">{t('timeline.col.state')}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((row) => {
                const s = row.item.schedule
                return (
                  <tr key={row.item.ticket.id} aria-rowindex={capped ? (index.get(row.item.ticket.id) ?? 0) + 2 : undefined}>
                    <th scope="row" style={{ paddingLeft: `${String(0.5 + row.depth)}rem` }}>
                      <small className="ticket-key">{row.item.ticket.key}</small> {row.item.ticket.title}
                      {row.hasChildren ? <span className="where-chip">{t('timeline.summary')}</span> : null}
                    </th>
                    <td>{row.item.assigneeName ?? '—'}</td>
                    <td>{s?.plannedStartAt ? formatZoned(s.plannedStartAt, zone, locale) : '—'}</td>
                    <td>{s?.isScheduleMilestone ? t('work.schedule.milestoneChip') : s?.durationMinutes != null ? formatMinutes(s.durationMinutes, labels) : '—'}</td>
                    <td>{s?.plannedEndAt ? formatZoned(s.plannedEndAt, zone, locale) : '—'}</td>
                    <td>{t(`work.category.${row.item.statusCategory}`)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  )
}

/**
 * Each Sprint's planned period (the band) and, where it differs, the actual start/end already recorded.
 * One line per Sprint; nothing here is a baseline or a snapshot.
 */
function SprintPeriods({ sprints }: { sprints: Array<{ id: string; name: string; state: Sprint['state']; startsOn: string; endsOn: string; startedAt: string | null; endedAt: string | null; timeZone: string }> }) {
  const { t } = useI18n()
  const rows = sprints.filter((sprint) => {
    if (!sprint.startedAt) return false
    return dayInZone(sprint.startedAt, sprint.timeZone) !== sprint.startsOn || (sprint.endedAt !== null && dayInZone(sprint.endedAt, sprint.timeZone) !== sprint.endsOn)
  })
  if (rows.length === 0) return null
  return (
    <ul className="sprint-periods" aria-label={t('timeline.sprintPeriods')}>
      {rows.map((sprint) => (
        <li key={sprint.id} className="sprint-actual-line">
          <strong>{sprint.name}</strong>{' · '}{t(`planning.sprint.state.${sprint.state}`)}{' · '}
          {t('timeline.sprintPlanned', { start: sprint.startsOn, end: sprint.endsOn })}{' · '}
          {sprint.endedAt
            ? t('timeline.sprintActual', { start: dayInZone(sprint.startedAt!, sprint.timeZone), end: dayInZone(sprint.endedAt, sprint.timeZone) })
            : t('timeline.sprintActualOngoing', { start: dayInZone(sprint.startedAt!, sprint.timeZone) })}
        </li>
      ))}
    </ul>
  )
}
