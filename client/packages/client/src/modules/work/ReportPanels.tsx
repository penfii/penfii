import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { BurndownPoint, EstimateUnit, ReportAmount, Sprint, SprintReport, VelocityEntry } from '@penfii/contracts'
import { formatStamp } from '../../format'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import type { MessageKey } from '../../i18n/messages'
import { queries } from '../../data/queries'
import { ChartScroll } from '../../ui/ChartScroll'
import { useChartScale } from '../../ui/chartScale'
import { useTicketPanel } from './panelParam'
import { QueryError, lostRead } from '../../ui/QueryError'
import './planning/planning.css'

type Translate = ReturnType<typeof useI18n>['t']

/** A sum in the Sprint's unit: `5 pt`, `7 h`, or a number of tasks. */
export function amountText(amount: ReportAmount, unit: EstimateUnit | undefined, t: Translate): string {
  return t(`report.unit.${unit ?? 'NONE'}`, { value: amount.value })
}

/** What an amount leaves out, so a total is never read as complete when it is not. */
function AmountNotes({ amount }: { amount: ReportAmount }) {
  const { t } = useI18n()
  const notes = [
    amount.unestimated > 0 ? t('report.note.unestimated', { count: amount.unestimated }) : '',
    amount.otherUnit > 0 ? t('report.note.otherUnit', { count: amount.otherUnit }) : '',
  ].filter(Boolean)
  return <dd className="report-notes">{notes.length > 0 ? notes.join(' · ') : t('report.note.none')}</dd>
}

// The chart's own sizes at the default text size; the text size multiplies them (the labels are rem), and the frame never shrinks the
// drawing below that, so the text is never smaller than its size: the box around it scrolls instead (PFI-146).
const WIDTH = 480
const HEIGHT = 170
const PAD = 30

/** The numbers of a chart for a text size `s`, and the props of its `svg`. */
function frame(s: number) {
  const width = WIDTH * s
  const height = HEIGHT * s
  const pad = PAD * s
  return { width, height, pad, svg: { className: 'report-chart', viewBox: `0 0 ${String(width)} ${String(height)}`, style: { minWidth: width } } }
}

/** A line over the points: inline SVG, with the same numbers in a table beside it. */
function Line({ values, label }: { values: number[]; label: string }) {
  const s = useChartScale()
  const { width: WIDTH, height: HEIGHT, pad: PAD, svg } = frame(s)
  const top = Math.max(...values, 1)
  const x = (index: number) => PAD + ((WIDTH - 2 * PAD) * index) / Math.max(values.length - 1, 1)
  const y = (value: number) => HEIGHT - PAD - ((HEIGHT - 2 * PAD) * value) / top
  return (
    <ChartScroll label={label}>
      <svg {...svg} role="img" aria-label={label}>
        <line x1={PAD} y1={HEIGHT - PAD} x2={WIDTH - PAD} y2={HEIGHT - PAD} className="axis" />
        <line x1={PAD} y1={PAD} x2={PAD} y2={HEIGHT - PAD} className="axis" />
        <text x={PAD - 4 * s} y={PAD + 4 * s} textAnchor="end" className="axis-label">{top}</text>
        <text x={PAD - 4 * s} y={HEIGHT - PAD + 4 * s} textAnchor="end" className="axis-label">0</text>
        <polyline className="series" fill="none" points={values.map((value, index) => `${String(x(index))},${String(y(value))}`).join(' ')} />
        {values.map((value, index) => (
          <circle key={index} className="dot" cx={x(index)} cy={y(value)} r={3 * s} />
        ))}
      </svg>
    </ChartScroll>
  )
}

/** A table of a report, in the box of the charts: on a narrow screen the box scrolls, and the keyboard and a screen reader can reach it. */
function ReportTable({ label, wide = false, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <ChartScroll label={label}>
      <table className="record-table report-table" data-wide={wide || undefined}>{children}</table>
    </ChartScroll>
  )
}

/** A day of the Sprint's own calendar, written the way the start stamp beside it is. */
function dayText(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))
}

function pointLabel(point: BurndownPoint, t: Translate, locale: string): string {
  return point.day ? dayText(point.day, locale) : `${t('report.burndown.start')} · ${formatStamp(point.at, locale)}`
}

function Burndown({ report }: { report: SprintReport }) {
  const { t, locale } = useI18n()
  const unit = report.sprint.estimateUnit
  const points = report.burndown
  if (points.length === 0) return null
  const first = pointLabel(points[0], t, locale)
  const last = pointLabel(points[points.length - 1], t, locale)
  return (
    <section className="report-section" aria-label={t('report.burndown')}>
      <h5>{t('report.burndown')}</h5>
      <Line values={points.map((point) => Number(point.remaining.value))} label={t('report.burndown.alt', { start: first, end: last, days: String(Math.max(points.length - 1, 0)) })} />
      <ReportTable label={t('report.burndown')}>
        <thead>
          <tr>
            <th scope="col">{t('report.burndown.when')}</th>
            <th scope="col">{t('report.burndown.remaining')}</th>
            <th scope="col">{t('report.burndown.tasks')}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point) => (
            <tr key={point.at}>
              <th scope="row">{pointLabel(point, t, locale)}</th>
              <td>{amountText(point.remaining, unit, t)}</td>
              <td>{point.remaining.tasks}</td>
            </tr>
          ))}
        </tbody>
      </ReportTable>
    </section>
  )
}

function Changes({ report }: { report: SprintReport }) {
  const { t, locale } = useI18n()
  const { open } = useTicketPanel()
  const unit = report.sprint.estimateUnit
  const shown = (value: string | null, other: boolean) => (other ? t('report.tickets.otherUnit') : value === null ? '—' : t(`report.unit.${unit ?? 'NONE'}`, { value }))
  return (
    <section className="report-section" aria-label={t('report.changes')}>
      <h5>{t('report.changes')}</h5>
      {report.changes.length === 0 ? <p className="hint">{t('report.changes.empty')}</p> : (
        <ReportTable label={t('report.changes')} wide>
          <thead>
            <tr>
              <th scope="col">{t('report.change.when')}</th>
              <th scope="col">{t('report.change.kind')}</th>
              <th scope="col">{t('report.change.ticket')}</th>
              <th scope="col">{t('report.change.estimate')}</th>
            </tr>
          </thead>
          <tbody>
            {report.changes.map((change, index) => (
              <tr key={`${change.at}:${change.ticket.id}:${change.kind}:${String(index)}`}>
                <td>{formatStamp(change.at, locale)}</td>
                <td>{t(`report.change.${change.kind}`)}</td>
                <td>
                  <button type="button" className="table-open" aria-label={t('work.board.openTicket', { key: change.ticket.key })} onClick={() => open(change.ticket.id)}>
                    <small className="ticket-key">{change.ticket.key}</small> {change.ticket.title}
                  </button>
                </td>
                <td>
                  {change.kind === 'ESTIMATE_CHANGED'
                    ? `${shown(change.estimateFrom, false)} → ${shown(change.estimateTo, change.otherUnit)}`
                    : shown(change.kind === 'ADDED' ? change.estimateTo : change.estimateFrom, change.otherUnit)}
                </td>
              </tr>
            ))}
          </tbody>
        </ReportTable>
      )}
    </section>
  )
}

function TicketResults({ report }: { report: SprintReport }) {
  const { t } = useI18n()
  const { open } = useTicketPanel()
  const unit = report.sprint.estimateUnit
  const estimate = (value: string | null, other: boolean) => (other && value === null ? t('report.tickets.otherUnit') : value === null ? '—' : t(`report.unit.${unit ?? 'NONE'}`, { value }))
  return (
    <section className="report-section" aria-label={t('report.tickets')}>
      <h5>{t('report.tickets')}</h5>
      {report.tickets.length === 0 ? <p className="hint">{t('report.tickets.empty')}</p> : (
        <ReportTable label={t('report.tickets')} wide>
          <thead>
            <tr>
              <th scope="col">{t('report.tickets.ticket')}</th>
              <th scope="col">{t('report.tickets.start')}</th>
              <th scope="col">{t('report.tickets.end')}</th>
              <th scope="col">{t('report.tickets.reason')}</th>
            </tr>
          </thead>
          <tbody>
            {report.tickets.map((row) => (
              <tr key={row.ticket.id} className={row.counted ? 'counted' : undefined}>
                <td>
                  <button type="button" className="table-open" aria-label={t('work.board.openTicket', { key: row.ticket.key })} onClick={() => open(row.ticket.id)}>
                    <small className="ticket-key">{row.ticket.key}</small> {row.ticket.title}
                  </button>
                  {!row.inBaseline ? <span className="where-chip report-added">{t('report.tickets.added')}</span> : null}
                </td>
                <td>{row.startCategory ? `${t(`work.category.${row.startCategory}`)} · ${estimate(row.startEstimate, row.otherUnit)}` : '—'}</td>
                <td>{row.endCategory ? `${t(`work.category.${row.endCategory}`)} · ${estimate(row.endEstimate, row.otherUnit)}` : '—'}</td>
                <td>{t(`report.reason.${row.reason}` as MessageKey)}</td>
              </tr>
            ))}
          </tbody>
        </ReportTable>
      )}
    </section>
  )
}

/**
 * The report of a running or finished Sprint: start plan, completed amount, plan adherence,
 * remaining work, Burndown with its table, scope changes and the result of each Ticket. A Sprint
 * that has no figures says why and shows nothing else. Everything is read from the server for the
 * person looking; the screen computes nothing.
 */
export function SprintReportPanel({ sprint }: { sprint: Sprint }) {
  const { t, locale } = useI18n()
  const report = useQuery(queries.sprintReport(sprint.id))
  if (report.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(report) || !report.data) return <QueryError query={report} message={t('report.loadError')} compact />
  const data = report.data
  if (!data.availability.available) {
    // A Sprint that never started has nothing to say; one that started before baselines did says why.
    if (data.availability.reason === 'NO_BASELINE' && sprint.state !== 'ACTIVE' && sprint.state !== 'COMPLETED') return null
    return (
      <section className="sprint-report" aria-label={t('report.title')}>
        <h4>{t('report.title')}</h4>
        <p className="hint" role="note">{t(`report.unavailable.${data.availability.reason ?? 'NO_BASELINE'}`)}</p>
      </section>
    )
  }
  const unit = data.sprint.estimateUnit
  const plan = data.startPlan
  const completed = data.completed
  const remaining = data.remaining
  const adherence = data.adherence
  return (
    <section className="sprint-report" aria-label={t('report.title')}>
      <h4>{t('report.title')}</h4>
      <p className="hint report-scope">
        {t('report.scope')}
        {data.provisional ? ` · ${t('report.provisional', { time: formatStamp(data.generatedAt, locale) })}` : ''}
      </p>
      {plan && completed && remaining && adherence ? (
        <dl className="report-figures">
          <div>
            <dt>{t('report.figure.plan')}</dt>
            <dd>{amountText(plan, unit, t)}</dd>
            <AmountNotes amount={plan} />
          </div>
          <div>
            <dt>{t('report.figure.completed')}</dt>
            <dd>{amountText(completed, unit, t)}</dd>
            <AmountNotes amount={completed} />
          </div>
          <div>
            <dt>{t('report.figure.adherence')}</dt>
            <dd>{adherence.notApplicable || adherence.percent === null ? t('report.adherence.na') : `${adherence.percent}%`}</dd>
            {adherence.notApplicable ? null : <dd className="report-notes">{t('report.adherence.detail', { done: amountText(adherence.completedFromPlan, unit, t), plan: amountText(plan, unit, t) })}</dd>}
          </div>
          <div>
            <dt>{t('report.figure.remaining')}</dt>
            <dd>{amountText(remaining, unit, t)}</dd>
            <dd className="report-notes">{t('report.tasks', { count: remaining.tasks })}</dd>
          </div>
        </dl>
      ) : null}
      <Burndown report={data} />
      <Changes report={data} />
      <TicketResults report={data} />
    </section>
  )
}

const BAR_NAME_CHARS = 12

function VelocityBars({ entries, label }: { entries: VelocityEntry[]; label: string }) {
  const s = useChartScale()
  const { width: WIDTH, height: HEIGHT, pad: PAD, svg } = frame(s)
  const values = entries.map((entry) => Number(entry.completed?.value ?? '0'))
  const top = Math.max(...values, 1)
  const slot = (WIDTH - 2 * PAD) / Math.max(values.length, 1)
  // A name cut for the axis is whole in the title of its bar and in the chart's own name (the children of an image are not read).
  const names = entries.map((entry) => entry.sprint.name)
  const named = names.some((name) => [...name].length > BAR_NAME_CHARS) ? `${label}: ${names.map((name, index) => `${name} ${String(values[index])}`).join(', ')}` : label
  return (
    <ChartScroll label={label}>
      <svg {...svg} role="img" aria-label={named}>
        <line x1={PAD} y1={HEIGHT - PAD} x2={WIDTH - PAD} y2={HEIGHT - PAD} className="axis" />
        <text x={PAD - 4 * s} y={PAD + 4 * s} textAnchor="end" className="axis-label">{top}</text>
        <text x={PAD - 4 * s} y={HEIGHT - PAD + 4 * s} textAnchor="end" className="axis-label">0</text>
        {values.map((value, index) => {
          const height = ((HEIGHT - 2 * PAD) * value) / top
          const center = PAD + slot * index + slot / 2
          const name = names[index]
          const chars = [...name]
          const barWidth = Math.min(slot * 0.7, 56 * s)
          return (
            <g key={entries[index].sprint.id}>
              <title>{`${name}: ${String(value)}`}</title>
              <rect className="bar" x={center - barWidth / 2} y={HEIGHT - PAD - height} width={barWidth} height={height} />
              <text x={center} y={HEIGHT - PAD - height - 4 * s} textAnchor="middle" className="axis-label">{value}</text>
              <text x={center} y={HEIGHT - PAD + 12 * s} textAnchor="middle" className="axis-label">{chars.length > BAR_NAME_CHARS ? `${chars.slice(0, BAR_NAME_CHARS - 1).join('')}…` : name}</text>
            </g>
          )
        })}
      </svg>
    </ChartScroll>
  )
}

/** Mean of the included completed amounts, one decimal. Null when nothing is included. */
export function velocityAverage(entries: VelocityEntry[]): number | null {
  const values = entries.filter((entry) => entry.included && entry.completed).map((entry) => Number(entry.completed?.value)).filter((value) => Number.isFinite(value))
  if (values.length === 0) return null
  return Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 10) / 10
}

/** One line on an active Sprint: the report's start, done, left, and how many scope changes. */
export function SprintSummaryStrip({ sprint }: { sprint: Sprint }) {
  const { t } = useI18n()
  const report = useQuery(queries.sprintReport(sprint.id))
  const data = report.data
  if (!data?.availability.available || !data.startPlan || !data.completed || !data.remaining) return null
  const unit = data.sprint.estimateUnit
  return (
    <p className="sprint-strip" role="status">
      {t('planning.sprint.strip', {
        plan: amountText(data.startPlan, unit, t),
        done: amountText(data.completed, unit, t),
        remaining: amountText(data.remaining, unit, t),
        changes: data.changes.length,
      })}
    </p>
  )
}

/** The completed amount of the last completed Sprints that share a unit; the others are listed apart. */
export function VelocityPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n()
  const velocity = useQuery(queries.projectVelocity(projectId))
  if (velocity.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(velocity) || !velocity.data) return <QueryError query={velocity} message={t('velocity.loadError')} compact />
  const data = velocity.data
  const included = data.sprints.filter((entry) => entry.included).reverse()
  const left = data.sprints.filter((entry) => !entry.included)
  return (
    <section className="velocity" aria-label={t('velocity.title')}>
      <h3>{t('velocity.title')}</h3>
      {data.sprints.length === 0 ? <p className="hint">{t('velocity.empty')}</p> : null}
      {data.sprints.length > 0 && included.length === 0 ? <p className="hint">{t('velocity.noneComparable')}</p> : null}
      {included.length > 0 && data.unit ? (
        <>
          <p className="hint">{t('velocity.lead', { unit: t(`velocity.unit.${data.unit}`) })} · {t('velocity.average', { value: amountText({ value: String(velocityAverage(included) ?? 0), tasks: included.length, unestimated: 0, otherUnit: 0 }, data.unit, t) })} · {t('report.scope')}</p>
          <VelocityBars entries={included} label={t('velocity.chart', { count: included.length })} />
          <ReportTable label={t('velocity.title')}>
            <thead>
              <tr>
                <th scope="col">{t('velocity.sprint')}</th>
                <th scope="col">{t('velocity.completed')}</th>
              </tr>
            </thead>
            <tbody>
              {included.map((entry) => (
                <tr key={entry.sprint.id}>
                  <th scope="row">{entry.sprint.name}</th>
                  <td>
                    {entry.completed ? amountText(entry.completed, data.unit ?? undefined, t) : '—'}
                    {entry.completed ? <AmountNotes amount={entry.completed} /> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </ReportTable>
        </>
      ) : null}
      {left.length > 0 ? (
        <>
          <h4>{t('velocity.excluded')}</h4>
          <ul className="velocity-left">
            {left.map((entry) => (
              <li key={entry.sprint.id}>
                {entry.sprint.name} · {entry.reason ? t(`velocity.reason.${entry.reason}`, { unit: t(`velocity.unit.${entry.sprint.estimateUnit ?? 'NONE'}`) }) : ''}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  )
}

/** The few numbers that tell where a Project stands, read live for the Tickets the person can see. */
export function StatusSummary(props: Parameters<typeof StatusSummaryBody>[0]) {
  // The texts are a catalog part (`report`): nothing is drawn until they are in.
  return <CatalogPart name="report"><StatusSummaryBody {...props} /></CatalogPart>
}

function StatusSummaryBody({ projectId }: { projectId: string }) {
  const { t, locale } = useI18n()
  const summary = useQuery(queries.projectStatusSummary(projectId))
  if (summary.isPending) return <p className="hint" role="status">{t('loading')}</p>
  if (lostRead(summary) || !summary.data) return <QueryError query={summary} message={t('status.loadError')} compact />
  const { distribution, blocked, dueSoon, today, dueWithinDays } = summary.data
  return (
    <section className="status-summary" aria-label={t('status.title')}>
      <h2>{t('status.title')}</h2>
      <div className="metric-row">
        <article className="metric">
          <span>{t('status.distribution')}</span>
          <strong>{t('status.total', { count: distribution.total })}</strong>
          <small>
            {[
              t('status.notStarted', { count: distribution.notStarted }),
              t('status.inProgress', { count: distribution.inProgress }),
              t('status.done', { count: distribution.done }),
              t('status.canceled', { count: distribution.canceled }),
            ].join(' · ')}
          </small>
        </article>
        <article className="metric" title={t('status.blockedHelp')}>
          <span>{t('status.blocked')}</span>
          <strong>{blocked}</strong>
          <small>{t('status.blockedHelp')}</small>
        </article>
        <article className="metric" title={t('status.dueSoonHelp', { today, days: String(dueWithinDays) })}>
          <span>{t('status.dueSoon')}</span>
          <strong>{dueSoon}</strong>
          <small>{t('status.dueSoonHelp', { today, days: String(dueWithinDays) })}</small>
        </article>
      </div>
      <p className="hint">{t('status.scope', { time: formatStamp(summary.data.generatedAt, locale) })}</p>
    </section>
  )
}
