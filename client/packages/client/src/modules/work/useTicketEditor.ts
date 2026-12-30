import { useCallback, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey, type TransitionExtra } from '@penfii/api-client'
import type { EstimateInput, ScheduleInput, Ticket } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { isAccessRefusal } from '../../ui/accessRefusal'
import { refreshTicket } from './refresh'
import { refreshTicketCard } from './boardCards'
import { errorCode, errorDetails } from './ticketModel'
import { hasRestricted } from '../markdown-editor/restricted'
import type { TransitionRunner } from './transition'
import { isOfflineRefusal, useClearWhenOnline } from '../../app/offlineWrites'
import { noAnswer } from '../../ui/lostAnswer'

export type TicketPatch = {
  title?: string
  descriptionMd?: string
  assigneeId?: string | null
  /** Cannot be cleared. */
  requesterId?: string
  priority?: string | null
  dueOn?: string | null
  labelIds?: string[]
  parentId?: string | null
  typeId?: string | null
  /** `null` clears the estimate. */
  estimate?: EstimateInput | null
  /** `null` clears the schedule; a schedule replaces the whole schedule. */
  schedule?: ScheduleInput | null
}

/**
 * M53: a write answered "not found" means the Ticket can no longer be seen (deleted, or the person's part in the Project
 * ended); "forbidden" means it can be read but no longer edited. Neither is worth a retry, and the panel says so.
 */
function accessFailure(code: string): EditFailure | null {
  return code === 'not_found' ? 'accessEnded' : code === 'forbidden' ? 'notEditable' : null
}

export type TicketConflict = { patch: TicketPatch; latest: Ticket; again: boolean }

export type EditFailure = 'save' | 'lost' | 'accessEnded' | 'notEditable' | 'invalidValue' | 'unfinished' | 'notAllowed' | 'move' | 'moveConflict' | 'blocked' | 'blockedCanceled' | 'parentArchived' | 'transitionNotAllowed' | 'transitionForbidden' | 'transitionInvalid' | 'transitionValidation'

/**
 * Edits one Ticket against the revision the person read. A stale revision never overwrites:
 * the attempted change is kept together with the latest ticket so both can be compared.
 */
export function useTicketEditor(ticket: Ticket | undefined, runTransition?: TransitionRunner, stateNameOf?: (stateId: string) => string) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<EditFailure | null>(null)
  const [conflict, setConflict] = useState<TicketConflict | null>(null)
  // SI-11: a failure that was only an offline refusal ends when the connection is back (the change was not made).
  const [offline, setOffline] = useState(false)
  const fail = useCallback((next: EditFailure | null, cause?: unknown) => {
    setOffline(next !== null && isOfflineRefusal(cause))
    setFailure(next)
  }, [])
  const clearOffline = useCallback(() => { setOffline(false); setFailure(null) }, [])
  useClearWhenOnline(offline && failure !== null, clearOffline)

  const store = useCallback(
    (updated: Ticket) => {
      // An edit's answer has no origin (only the single read carries it); the one on screen stays until the re-read.
      const previous = queryClient.getQueryData<Ticket>(queryKeys.ticket(updated.id))
      queryClient.setQueryData(queryKeys.ticket(updated.id), previous?.origin && !updated.origin ? { ...updated, origin: previous.origin } : updated)
      // The lists are read in the background: the controls are free as soon as the server has answered. What is read now
      // is also what lets the feed's echo of this write be left alone (ownWrites.ts).
      void refreshTicketCard(queryClient, updated.id, updated.projectId)
    },
    [queryClient],
  )

  const loadLatest = useCallback(
    async (current: Ticket, patch: TicketPatch, again: boolean) => {
      const latest = await api.getTicket(current.id)
      queryClient.setQueryData(queryKeys.ticket(current.id), latest)
      void refreshTicket(queryClient, current.id, current.projectId)
      setConflict({ patch, latest, again })
    },
    [queryClient],
  )

  const send = useCallback(
    async (current: Ticket, patch: TicketPatch, again: boolean): Promise<boolean> => {
      setBusy(true)
      fail(null)
      try {
        const updated = await api.updateTicket(current.id, { ...patch, expectedRevision: current.revisionNo }, newIdempotencyKey())
        setConflict(null)
        store(updated)
        return true
      } catch (cause) {
        const code = errorCode(cause)
        if (code === 'version_conflict') {
          try {
            await loadLatest(current, patch, again)
          } catch (error) {
            // This read goes around the cache: a refusal is told to it by asking the Ticket again.
            if (isAccessRefusal(error)) void queryClient.invalidateQueries({ queryKey: queryKeys.ticket(current.id) })
            fail('save')
          }
        } else if (accessFailure(code)) {
          fail(accessFailure(code))
          // Reading the Ticket again turns the panel into the access-ended view, with the person's text.
          void queryClient.invalidateQueries({ queryKey: queryKeys.ticket(current.id) })
        } else if (code === 'estimate_not_allowed' || code === 'estimate_unit_mismatch' || code === 'schedule_invalid') {
          // The value was understood and the data does not allow it; the person fixes the value.
          fail('invalidValue')
        } else {
          fail(noAnswer(cause) ? 'lost' : 'save', cause)
        }
        return false
      } finally {
        setBusy(false)
      }
    },
    [fail, loadLatest, queryClient, store],
  )

  const save = useCallback((patch: TicketPatch, revisionNo = ticket?.revisionNo) =>
    ticket && revisionNo !== undefined ? send({ ...ticket, revisionNo }, patch, false) : Promise.resolve(false), [send, ticket])

  /** Re-applies the kept change on top of the latest ticket the person has now seen. */
  const reapply = useCallback(async () => {
    if (!conflict || hasRestricted(conflict.patch.descriptionMd ?? '')) return false
    return send(conflict.latest, conflict.patch, true)
  }, [conflict, send])

  const discard = useCallback(() => setConflict(null), [])

  const changeStatus = useCallback(
    async (statusId: string): Promise<boolean> => {
      if (!ticket || statusId === ticket.statusId) return true
      setBusy(true)
      fail(null)
      try {
        const attempt = async (extra: TransitionExtra) => {
          const updated = await api.changeTicketStatus(ticket.id, { expectedRevision: ticket.revisionNo, statusId, ...extra }, newIdempotencyKey())
          store(updated)
        }
        if (runTransition) {
          const outcome = await runTransition({ id: ticket.id, key: ticket.key, title: ticket.title, projectId: ticket.projectId }, stateNameOf?.(statusId) ?? '', attempt)
          if (outcome.ok) return true
          if (outcome.cancelled) return false
          throw outcome.cause
        }
        await attempt({})
        return true
      } catch (cause) {
        const code = errorCode(cause)
        fail(
          code === 'not_found' ? 'accessEnded'
          : code === 'unfinished_subtasks' ? 'unfinished'
          : code === 'dependency_blocked' ? (Number(errorDetails(cause).canceledBlockers ?? 0) > 0 ? 'blockedCanceled' : 'blocked')
          : code === 'version_conflict' ? 'moveConflict'
          : code === 'forbidden' ? 'notAllowed'
          : code === 'transition_not_allowed' ? 'transitionNotAllowed'
          : code === 'transition_forbidden' ? 'transitionForbidden'
          : code === 'transition_selection_invalid' ? 'transitionInvalid'
          : code === 'transition_validation_failed' ? 'transitionValidation'
          : code === 'parent_archived' ? 'parentArchived'
          : noAnswer(cause) ? 'lost' : 'move',
          cause,
        )
        void refreshTicket(queryClient, ticket.id, ticket.projectId)
        return false
      } finally {
        setBusy(false)
      }
    },
    [fail, queryClient, store, ticket, runTransition, stateNameOf],
  )

  /** Runs a command that returns the changed Ticket (Sprint, Milestones) and shows its result. */
  const perform = useCallback(
    async (action: () => Promise<Ticket>): Promise<boolean> => {
      if (!ticket) return false
      setBusy(true)
      fail(null)
      try {
        store(await action())
        return true
      } catch (cause) {
        fail(accessFailure(errorCode(cause)) ?? (noAnswer(cause) ? 'lost' : 'save'), cause)
        void refreshTicket(queryClient, ticket.id, ticket.projectId)
        return false
      } finally {
        setBusy(false)
      }
    },
    [fail, queryClient, store, ticket],
  )

  return { busy, failure, conflict, save, reapply, discard, changeStatus, perform, clearFailure: () => fail(null) }
}
