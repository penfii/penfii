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

  it('reads the figures of a Sprint on screen again, once for a burst of changes, and those of no other Sprint', async () => {
    const client = new QueryClient()
    const reads = { report: vi.fn(async () => 'report'), results: vi.fn(async () => 'results'), preview: vi.fn(async () => 'preview'), unseen: vi.fn(async () => 'unseen'), velocity: vi.fn(async () => 'velocity') }
    const watch = (queryKey: readonly unknown[], queryFn: () => Promise<unknown>) => new QueryObserver(client, { queryKey, queryFn, staleTime: Infinity }).subscribe(() => undefined)
    const stops = [watch(queryKeys.sprintReport('s1'), reads.report), watch(queryKeys.sprintResults('s1'), reads.results), watch(queryKeys.sprintPreview('s1'), reads.preview), watch(queryKeys.projectVelocity('p1'), reads.velocity)]
    // A report that was looked at and folded again.
    await client.fetchQuery({ queryKey: queryKeys.sprintReport('s2'), queryFn: reads.unseen })
    await vi.waitFor(() => expect(client.isFetching()).toBe(0))
    const counts = () => Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, read.mock.calls.length]))
    expect(counts()).toEqual({ report: 1, results: 1, preview: 1, unseen: 1, velocity: 1 })
    // Done, taken into the Sprint, taken out of it: by somebody else, in one batch.
    await refreshTicketChanges(client, 'p1', [{ ticketId: 't1', kind: 'ticket.status_changed' }, { ticketId: 't2', kind: 'ticket.sprint_changed' }, { ticketId: 't3', kind: 'ticket.sprint_changed' }])
    // Velocity changes only with a command on a Sprint.
    expect(counts()).toEqual({ report: 2, results: 2, preview: 2, unseen: 1, velocity: 1 })
    // By oneself.
    await refreshTicket(client, 't1', 'p1')
    expect(counts()).toEqual({ report: 3, results: 3, preview: 3, unseen: 1, velocity: 1 })
    // A comment moves no figure.
    await refreshTicketChanges(client, 'p1', [{ ticketId: 't1', kind: 'ticket.commented' }])
    expect(counts()).toEqual({ report: 3, results: 3, preview: 3, unseen: 1, velocity: 1 })
    // The folded report is read when it is opened again.
    expect(client.getQueryState(queryKeys.sprintReport('s2'))?.isInvalidated).toBe(true)
    stops.forEach((stop) => stop())
  })

  it('leaves the report of a Sprint that is over alone: its figures are recorded', async () => {
    const client = new QueryClient()
    client.setQueryData(queryKeys.projectPlanning('p1'), { sprints: [{ id: 's1', state: 'ACTIVE' }, { id: 's2', state: 'COMPLETED' }, { id: 's3', state: 'CANCELED' }], milestones: [] })
    // s9 is in no plan that is held: it may be running.
    for (const id of ['s1', 's2', 's3', 's9']) client.setQueryData(queryKeys.sprintReport(id), 'report')
    await refreshTicketChanges(client, 'p1', [{ ticketId: 't1', kind: 'ticket.status_changed' }])
    expect(['s1', 's2', 's3', 's9'].filter((id) => client.getQueryState(queryKeys.sprintReport(id))?.isInvalidated)).toEqual(['s1', 's9'])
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
