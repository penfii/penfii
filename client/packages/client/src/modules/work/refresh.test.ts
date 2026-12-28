import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../../data/queryKeys'
import { holdTicketReadsForTrash, refreshTicket, refreshTicketChanges } from './refresh'

describe('refreshTicket', () => {
  it('also marks the Project Timeline list stale, so a saved schedule shows without a reload', async () => {
    const client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    await refreshTicket(client, 't1', 'p1')
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.projectSchedule('p1') }))
  })

  it("marks the Project's status counts stale, so a teammate's or a rule's state change shows on an open Project page", async () => {
    const client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    await refreshTicketChanges(client, 'p1', [{ ticketId: 't1', kind: 'ticket.status_changed' }])
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.projectStatusSummary('p1') }))
  })

  it("marks the Ticket's comments stale, so a teammate's new comment shows in an open panel", async () => {
    const client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    await refreshTicket(client, 't1', 'p1')
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.ticketComments('t1') }))
  })

  it("marks the Ticket's body files stale, so files a teammate adds or removes show in an open panel", async () => {
    const client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    await refreshTicket(client, 't1', 'p1')
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.ticketAttachments('t1') }))
  })

  it("marks the parent's progress and child list stale for a child seen only in that parent's list", async () => {
    const client = new QueryClient()
    // The child's own detail was never opened: only the parent's child list holds it.
    client.setQueryData(queryKeys.ticketChildren('parent'), [{ id: 'kid' }])
    const spy = vi.spyOn(client, 'invalidateQueries')
    await refreshTicket(client, 'kid', 'p1')
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.ticket('parent') }))
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: queryKeys.ticketChildren('parent') }))
  })

  it('holds detail refetches during trash while refreshing other tickets, and can resume them on failure', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    const fetchHeld = vi.fn(async () => [])
    const fetchOther = vi.fn(async () => [])
    const held = new QueryObserver(client, { queryKey: queryKeys.ticketDependencies('held'), queryFn: fetchHeld, initialData: [] })
    const other = new QueryObserver(client, { queryKey: queryKeys.ticketDependencies('other'), queryFn: fetchOther, initialData: [] })
    const stopHeld = held.subscribe(() => undefined)
    const stopOther = other.subscribe(() => undefined)
    try {
      const release = holdTicketReadsForTrash(client, 'held')
      await refreshTicketChanges(client, 'project', [{ ticketId: 'held', kind: 'ticket.unarchived' }])
      expect(fetchHeld).not.toHaveBeenCalled()
      expect(fetchOther).toHaveBeenCalledTimes(1)
      release()
      await refreshTicket(client, 'held', 'project')
      expect(fetchHeld).toHaveBeenCalledTimes(1)
    } finally {
      stopHeld()
      stopOther()
    }
  })
})
