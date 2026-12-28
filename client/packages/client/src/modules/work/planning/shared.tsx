import { useRef, useState } from 'react'
import type { MessageKey } from '../../../i18n/messages'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../../api'
import { useI18n } from '../../../i18n/I18nProvider'
import { queryKeys } from '../../../data/queryKeys'
import { queries } from '../../../data/queries'
import { moveErrorKey } from '../moveErrors'
import { refreshTicket } from '../refresh'
import { errorCode } from '../ticketModel'
import { workTicketsFromBoard, type WorkTicket } from '../viewModel'
import { afterOwnWrite } from '../../../data/ownWrites'
import { useProjectBoard } from '../useProjectBoard'

export type Mode = 'sprints' | 'milestones'

/** The most a Sprint goal or a Milestone description may hold, in characters (the server's limit). */
export const SHORT_TEXT_MAX = 500

export type Run = (action: () => Promise<unknown>) => Promise<boolean>

/** What a Sprint or Milestone command changes; read again after it, also when it was refused. */
export function shownAfterPlanning(projectId: string) {
  return [
    queryKeys.projectPlanning(projectId),
    queryKeys.projectBoard(projectId),
    queryKeys.all.sprintResults,
    queryKeys.all.sprintReport,
    queryKeys.projectVelocity(projectId),
    queryKeys.projectStatusSummary(projectId),
    queryKeys.projectViews(projectId),
  ]
}

/** The writes of a Sprint goal or a Milestone description: the editor itself says that someone saved first. */
export function useShortWrite(projectId: string) {
  const queryClient = useQueryClient()
  return {
    async write(action: () => Promise<unknown>): Promise<void | 'conflict'> {
      try {
        await afterOwnWrite(queryClient, shownAfterPlanning(projectId), action)
      } catch (cause) {
        if (errorCode(cause) === 'version_conflict') return 'conflict'
        throw cause
      }
    },
    planning: () => queryClient.fetchQuery({ ...queries.projectPlanning(projectId), staleTime: 0 }),
  }
}

/** The Project's Tickets as the rows List shows, loaded once for every list on the page. */
export function useProjectRows(projectId: string, workspaceId: string) {
  const board = useProjectBoard(projectId)
  const space = useQuery(queries.space(workspaceId))
  const name = space.data?.projects.find((project) => project.id === projectId)?.name ?? ''
  const channels = new Map((space.data?.channels ?? []).filter((channel) => channel.projectId === projectId).map((channel) => [channel.id, channel.name]))
  return { board: board.data, tickets: board.data ? workTicketsFromBoard(board.data, name, channels) : [] }
}

/**
 * A State change from a Sprint or Milestone list. A row waits for its own request (a second pick on it is ignored) while
 * the other rows stay usable. A refused change leaves the row in the State the server holds and says why, naming the
 * Ticket, until that row is changed again; each row keeps its own message.
 */
export function useRowStateChange(projectId: string) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<Set<string>>(() => new Set())
  const [refusals, setRefusals] = useState<Map<string, { key: string; reason: MessageKey }>>(() => new Map())
  const without = <T,>(items: Map<string, T>, id: string) => {
    const next = new Map(items)
    next.delete(id)
    return next
  }
  async function change(ticket: WorkTicket, stateId: string) {
    if (busy.has(ticket.id)) return
    setBusy((items) => new Set(items).add(ticket.id))
    setRefusals((items) => without(items, ticket.id))
    try {
      await api.changeTicketStatus(ticket.id, { expectedRevision: ticket.revisionNo, statusId: stateId }, newIdempotencyKey())
    } catch (cause) {
      setRefusals((items) => new Map(items).set(ticket.id, { key: ticket.key, reason: moveErrorKey(cause) }))
    } finally {
      setBusy((items) => {
        const next = new Set(items)
        next.delete(ticket.id)
        return next
      })
      await refreshTicket(queryClient, ticket.id, projectId).catch(() => undefined)
    }
  }
  return { busy, refusals, change: (ticket: WorkTicket, stateId: string) => void change(ticket, stateId) }
}

export function StateRefusals({ refusals }: { refusals: Map<string, { key: string; reason: MessageKey }> }) {
  const { t } = useI18n()
  return (
    <div role="alert" className="planning-refusals">
      {[...refusals.entries()].map(([id, refusal]) => (
        <p key={id} className="board-error" data-ticket={id}>{t('planning.stateRefused', { key: refusal.key, reason: t(refusal.reason) })}</p>
      ))}
    </div>
  )
}

export function labelSet(t: ReturnType<typeof useI18n>['t']) {
  return {
    unassigned: t('view.group.none'),
    noPriority: t('view.group.noPriority'),
    backlog: t('view.group.backlog'),
    priority: (value: string) => t(`work.priority.${value as 'LOW'}`),
    category: (value: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE' | 'CANCELED') => t(`work.category.${value}`),
    noMilestone: t('view.group.noMilestone'),
    noLabel: t('view.group.noLabel'),
  }
}

/**
 * The Idempotency-Key of a create form: a retry of the same content reuses it, so a request whose answer was lost does not
 * create twice (PFI-215); changed content is a new request. The dialog closes on success, which forgets the key.
 */
export function useRetryKey(): (body: object) => string {
  const sent = useRef<{ signature: string; key: string } | null>(null)
  return (body) => {
    const signature = JSON.stringify(body)
    if (sent.current?.signature !== signature) sent.current = { signature, key: newIdempotencyKey() }
    return sent.current.key
  }
}
