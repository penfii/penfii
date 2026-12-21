import { Button } from '../../design/ui'
import { ActionMenu, type ActionItem } from '../../design/ActionMenu'
import { formatDate, formatStamp } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { rowActor, rowAt, rowLabel, rowProjectName, type LifecycleRow, type TrashRow } from './lifecycleRows'
import type { LifecycleMode } from './useLifecycleLists'

type Translate = ReturnType<typeof useI18n>['t']

/** Why a permanent deletion is not offered to this person for this row now, or null when it is. */
export function purgeReason(row: TrashRow, t: Translate): string | null {
  if (row.kind === 'DOC') return row.doc.canPurge ? null : t('life.refusal.doc')
  if (row.kind === 'TICKET') {
    const blocked = row.ticket.purgeBlocked
    return blocked ? t(`life.blocked.${blocked}`) : null
  }
  const refusal = row.space.purgeRefusal
  if (refusal) return t(row.kind === 'PROJECT' ? 'life.refusal.project' : 'life.refusal.channel')
  const blocked = row.space.purgeBlocked
  return blocked ? t(`life.blocked.${blocked}`) : null
}

/** When the automatic deletion takes the row, as the screen says it; only a date the server gave is ever shown. */
function autoText(row: TrashRow, t: Translate, locale: string): string {
  if (row.kind === 'DOC') return t('life.auto.none')
  const at = row.kind === 'TICKET' ? row.ticket.purgeAt : row.space.purgeAt
  const blocked = row.kind === 'TICKET' ? row.ticket.purgeBlocked : row.space.purgeBlocked
  if (at && blocked) return t('life.auto.held', { reason: t(`life.blocked.${blocked}`) })
  if (at) return t('life.auto.at', { date: formatDate(locale, { dateStyle: 'medium' }, new Date(at)) })
  return row.kind === 'TICKET' ? t('life.auto.none') : t('life.purge.rowAuto.off')
}

/** The line under the name. */
function subline(row: LifecycleRow, t: Translate): string {
  const parts: Array<string | null | undefined> = []
  if (row.kind === 'DOC') {
    parts.push(row.doc.pages > 1 ? t('life.trash.docPages', { count: String(row.doc.pages) }) : null)
  } else if (row.kind === 'TICKET') {
    parts.push(rowProjectName(row))
    if ('archived' in row.ticket && row.ticket.archived) parts.push(t('life.trash.restoresArchived'))
    if ('trashed' in row.ticket && row.ticket.trashed) parts.push(t('life.archive.alsoTrashed'))
  } else if (row.kind === 'PROJECT') {
    parts.push(row.space.ticketPrefix)
    if ('ticketCount' in row.space && row.space.ticketCount != null) parts.push(t('life.archive.tickets', { count: String(row.space.ticketCount) }))
    if ('restoresTo' in row.space && row.space.restoresTo === 'ARCHIVED') parts.push(t('life.trash.restoresArchived'))
  } else {
    const space = row.space
    parts.push(space.projectName ? t('life.trash.channelIn', { project: space.projectName }) : space.visibility === 'PRIVATE' ? t('life.trash.channelPrivate') : t('life.trash.channelPublic'))
    if ('restoresTo' in space && space.restoresTo === 'ARCHIVED') parts.push(t('life.trash.restoresArchived'))
  }
  return parts.filter(Boolean).join(' · ')
}

/** What an archived row is, in words: what stays and what stops. */
function statusLines(row: LifecycleRow, t: Translate): { lines: string[]; held: string | null } {
  if (row.kind === 'PROJECT') return { lines: [t('life.archive.status.project')], held: null }
  if (row.kind === 'CHANNEL') {
    const following = 'projectArchived' in row.space && row.space.projectArchived
    return { lines: [t('life.archive.status.channel'), ...(following ? [t('life.archive.status.followsProject')] : [])], held: null }
  }
  if (row.kind === 'TICKET' && 'trashed' in row.ticket && row.ticket.trashed) return { lines: [t('life.archive.status.ticketTrashedNote')], held: t('life.archive.status.ticketTrashed') }
  return { lines: [t('life.archive.status.ticket')], held: null }
}

export type RowState = 'idle' | 'restoring' | 'purging'

export type RowHandlers = {
  toggle: () => void
  primary: () => void
  open: () => void
  purge: () => void
  toTrash: () => void
  audit: () => void
}

/**
 * One row of the archive or the trash. On a wide screen it is a line of cells (name and where it is, kind, who and when, what
 * happens next, the actions) whose header is hidden from assistive technology because each cell names its own field; on a narrow one
 * it is three lines with the kind folded into the second. Each row ends in the one button that undoes it (Restore, Unarchive) and a
 * `⋯` menu, a sheet on a phone, for the rest: a permanent deletion that is not the person's to do stays in the menu, dimmed, with
 * the reason under it.
 */
export function LifecycleRowView({ mode, row, selecting, chosen, state, locked, handlers }: {
  mode: LifecycleMode
  row: LifecycleRow
  selecting: boolean
  chosen: boolean
  state: RowState
  /** Another action is running: the buttons wait. */
  locked: boolean
  handlers: RowHandlers
}) {
  const { t, locale } = useI18n()
  const label = rowLabel(row)
  const at = formatStamp(rowAt(row), locale)
  const actor = rowActor(row) || (mode === 'archive' ? t('life.archive.bySystem') : t('life.trash.bySystem'))
  const sub = subline(row, t)
  const kindName = t(`life.trash.kind.${row.kind}`)
  const trashRow = mode === 'trash' ? (row as TrashRow) : null
  const status = mode === 'archive' ? statusLines(row, t) : null
  const reason = trashRow ? purgeReason(trashRow, t) : null
  const waiting = state !== 'idle'
  const noRestore = row.kind === 'DOC' && !row.doc.canRestore

  const items: ActionItem[] = []
  items.push({ key: 'open', label: t('life.row.open'), onSelect: handlers.open })
  if (trashRow) {
    items.push({ key: 'audit', label: t('life.row.audit'), onSelect: handlers.audit })
    items.push({ key: 'purge', label: t('life.purge.menu'), danger: true, disabled: waiting || locked || reason !== null, hint: reason ?? t('life.purge.menuHint'), onSelect: handlers.purge })
  } else {
    items.push({ key: 'trash', label: t('life.row.toTrash'), danger: true, disabled: waiting || locked, onSelect: handlers.toTrash })
  }

  const disabledUnarchive = mode === 'archive' && status?.held != null
  const primaryLabel = mode === 'trash' ? t('life.trash.restore') : t('life.archive.unarchive')
  const primaryName = mode === 'trash' ? t('life.trash.restoreItem', { name: label }) : t('life.archive.unarchiveItem', { name: label })

  return (
    <li className={['life-trash-row', `is-${mode}`, chosen ? 'is-selected' : '', selecting ? 'is-selecting' : '', waiting ? 'is-purging' : ''].filter(Boolean).join(' ')} aria-busy={waiting || undefined} data-row={row.key}>
      {selecting ? <input type="checkbox" checked={chosen} aria-label={t('life.trash.selectItem', { name: label })} disabled={disabledUnarchive || row.kind === 'DOC'} onChange={handlers.toggle} /> : <span aria-hidden="true" />}
      <span className="life-trash-name">
        <strong>{label}</strong>
        {sub ? <small>{sub}</small> : null}
        <small className="life-trash-fold">{kindName} · {actor} · {at}</small>
      </span>
      <span className="life-trash-kind">{kindName}</span>
      <span className="life-trash-meta">
        <span>{t('life.trash.by', { name: actor, date: at })}</span>
      </span>
      <span className="life-trash-next">
        {trashRow ? (
          <small className="life-trash-auto">{autoText(trashRow, t, locale)}</small>
        ) : status ? (
          <>
            {status.held ? <small className="life-trash-held">{status.held}</small> : null}
            {status.lines.map((line) => <small key={line} className="life-trash-auto">{line}</small>)}
          </>
        ) : null}
      </span>
      <span className="life-trash-actions">
        {state === 'purging' ? <span role="status">{t('life.purge.rowBusy')}</span> : null}
        {state === 'restoring' ? <span role="status">{mode === 'trash' ? t('life.trash.restoring') : t('life.archive.unarchiving')}</span> : null}
        <Button type="button" variant="secondary" data-restore="" disabled={waiting || locked || disabledUnarchive || noRestore} aria-busy={state === 'restoring' || undefined} aria-label={primaryName} onClick={handlers.primary}>
          {primaryLabel}
        </Button>
        <ActionMenu label={t('life.row.actions', { name: label })} items={items} triggerProps={{ 'data-row-menu': row.key }} />
      </span>
    </li>
  )
}
