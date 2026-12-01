import type { CSSProperties, ReactNode, Ref } from 'react'
import type { ReferenceCandidate, ReferenceCandidates } from '@penfii/contracts'
import { useI18n } from '../i18n/I18nProvider'
import type { MentionCandidate } from './editorExtensions'
import { REFERENCE_MARK, type ObjectKind } from './reference'

/** The Tickets and Docs for one query: asked for, answered, or failed (and offered again with Try again). */
export type ReferenceState = {
  query: string
  status: 'idle' | 'loading' | 'ok' | 'error'
  found: ReferenceCandidates | null
  peopleError?: boolean
  kind?: ObjectKind
  expanded?: ObjectKind[]
}

/** A row that can be chosen: a person (a mention) or a Ticket or Doc (a reference). */
export type MentionRow = { kind: 'person'; person: MentionCandidate } | { kind: 'object'; item: ReferenceCandidate }

export type MentionUi = {
  people: MentionCandidate[]
  /** Null when this editor offers people only. */
  refs: ReferenceState | null
  /** Every row that can be chosen, in the order shown: people, then Tickets, then Docs. */
  rows: MentionRow[]
  selected: number
  rect: DOMRect | null
  choose: (row: MentionRow) => void
  retry: () => void
  more: (kind: ObjectKind) => void
}

export const MENTION_LIST_ID = 'mention-suggestions'
export const MENTION_RETRY_ID = 'mention-suggestions-retry'
export const mentionOptionId = (index: number) => `${MENTION_LIST_ID}-${String(index)}`

/** The rows of a list in the order they are shown and chosen. */
export function mentionRows(people: MentionCandidate[], refs: ReferenceState | null): MentionRow[] {
  const found = refs?.found
  return [
    ...people.map((person): MentionRow => ({ kind: 'person', person })),
    ...(found?.tickets ?? []).map((item): MentionRow => ({ kind: 'object', item })),
    ...(found?.docs ?? []).map((item): MentionRow => ({ kind: 'object', item })),
  ]
}

export function mergeMentionCandidates(previous: ReferenceCandidates | null, found: ReferenceCandidates, kind?: ObjectKind): ReferenceCandidates {
  if (!previous || !kind) return found
  if (kind === 'TICKET') return { ...previous, tickets: found.tickets, moreTickets: found.moreTickets }
  return { ...previous, docs: found.docs, moreDocs: found.moreDocs }
}

/** Room for the list above or below the caret, in the part of the window that is visible (a phone keyboard takes the rest). */
function placement(rect: DOMRect | null): CSSProperties {
  const viewport = typeof window !== 'undefined' ? window.visualViewport : null
  const top = viewport?.offsetTop ?? 0
  const height = viewport?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 600)
  const width = viewport?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 360)
  // At most a short list's height; at least two rows, scrolled inside, however little room the keyboard leaves.
  const fit = (room: number) => Math.min(320, Math.max(88, room))
  if (!rect) return { left: 8, bottom: 8, maxHeight: fit(height - 16) }
  const below = top + height - rect.bottom - 12
  const above = rect.top - top - 12
  const left = Math.max(8, Math.min(rect.left, width - 288))
  // Below the caret when there is room for a few rows there or more room than above; otherwise above it.
  if (below >= 180 || below >= above) return { left, top: rect.bottom + 4, maxHeight: fit(below) }
  return { left, bottom: (typeof window !== 'undefined' ? window.innerHeight : height) - rect.top + 4, maxHeight: fit(above) }
}

function ObjectRow({ item }: { item: ReferenceCandidate }) {
  const { t } = useI18n()
  return (
    <>
      <span className="mention-name"><span aria-hidden="true" className="mention-kind">{REFERENCE_MARK[item.kind]}</span> {item.key ? <span className="mention-key">{item.key}</span> : null} {item.title}</span>
      <small className="mention-detail">
        {[item.context, item.status, item.restricted ? t('mention.restricted') : null].filter(Boolean).join(' · ')}
      </small>
    </>
  )
}

/**
 * What matches what follows `@`: people, Tickets and Docs, each kind under its own heading. It says nothing about who will
 * be notified (a person outside the channel is only drawn dimmer; the server decides who is told) and a Ticket or Doc is only
 * one the writer can read now. Headings, the status lines and Try again are not choices.
 */
export function MentionList({ ui, rootRef }: { ui: MentionUi; rootRef?: Ref<HTMLDivElement> }) {
  const { t } = useI18n()
  const refs = ui.refs
  const found = refs?.found
  let index = -1
  const option = (row: MentionRow, content: ReactNode, extraClass = '') => {
    index += 1
    const at = index
    return (
      <li
        key={row.kind === 'person' ? `p:${row.person.id}` : `${row.item.kind}:${row.item.id}`}
        id={mentionOptionId(at)}
        role="option"
        aria-selected={at === ui.selected}
        className={['mention-option', at === ui.selected ? 'is-selected' : '', extraClass].filter(Boolean).join(' ')}
        onClick={() => ui.choose(row)}
      >
        {content}
      </li>
    )
  }
  const nothing = ui.rows.length === 0
  const failed = refs?.status === 'error' || refs?.peopleError
  const more = (kind: ObjectKind) => refs?.expanded?.includes(kind)
    ? <p className="mention-more">{t('mention.more')}</p>
    : (
        <button type="button" className="btn btn-ghost btn-small mention-more" disabled={refs?.status === 'loading'}
          onClick={() => ui.more(kind)}>
          {t(kind === 'TICKET' ? 'mention.showMoreTickets' : 'mention.showMoreDocs')}
        </button>
      )
  return (
    <div
      ref={rootRef}
      className="mention-list"
      style={{ position: 'fixed', overflowY: 'auto', overscrollBehavior: 'contain', ...placement(ui.rect) }}
      // A press on the list must not take the focus (and the caret) out of the editor first.
      onPointerDown={(event) => {
        if (!(event.target instanceof Element && event.target.closest('button'))) event.preventDefault()
      }}
      onMouseDown={(event) => {
        if (!(event.target instanceof Element && event.target.closest('button'))) event.preventDefault()
      }}
    >
      {nothing && (!refs || refs.status !== 'loading') && !failed ? (
        <p className="mention-empty" role="status">{refs && refs.query ? t('mention.refsEmpty') : t('mention.empty')}</p>
      ) : null}
      {nothing ? null : (
        <ul id={MENTION_LIST_ID} role="listbox" aria-label={t('mention.suggestions')}>
          {ui.people.length > 0 ? (
            <li role="presentation">
              {refs ? <span className="mention-group">{t('mention.people')}</span> : null}
              <ul role="group" aria-label={t('mention.people')}>
                {ui.people.map((person) =>
                  option(
                    { kind: 'person', person },
                    <>
                      <span className="mention-name">{person.name}</span>
                      {person.detail ? <small className="mention-detail">{person.detail}</small> : null}
                      {person.member ? null : <span className="visually-hidden">{t('mention.nonMember')}</span>}
                    </>,
                    person.member ? '' : 'is-nonmember',
                  ),
                )}
              </ul>
            </li>
          ) : null}
          {found && found.tickets.length > 0 ? (
            <li role="presentation">
              <span className="mention-group">{t('mention.tickets')}</span>
              <ul role="group" aria-label={t('mention.tickets')}>
                {found.tickets.map((item) => option({ kind: 'object', item }, <ObjectRow item={item} />))}
              </ul>
            </li>
          ) : null}
          {found && found.docs.length > 0 ? (
            <li role="presentation">
              <span className="mention-group">{t('mention.docs')}</span>
              <ul role="group" aria-label={t('mention.docs')}>
                {found.docs.map((item) => option({ kind: 'object', item }, <ObjectRow item={item} />))}
              </ul>
            </li>
          ) : null}
        </ul>
      )}
      {found?.moreTickets || found?.moreDocs ? (
        <div className="mention-actions">
          {found.moreTickets ? more('TICKET') : null}
          {found.moreDocs ? more('DOC') : null}
        </div>
      ) : null}
      {refs?.status === 'loading' ? <p className="mention-empty" role="status">{t('mention.refsLoading')}</p> : null}
      {failed ? (
        <div className="mention-error" role="alert">
          <span>{t(refs.status === 'error' ? 'mention.refsError' : 'mention.peopleError')}</span>
          <button type="button" id={MENTION_RETRY_ID} className="btn btn-secondary btn-small" onClick={() => ui.retry()}>
            {t('mention.retry')}
          </button>
        </div>
      ) : null}
    </div>
  )
}
