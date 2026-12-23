import { QueryObserver, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { queryKeys } from '../queryKeys'
import { createQueryClient } from './queryClient'

const clients: QueryClient[] = []
afterEach(() => { clients.splice(0).forEach((client) => client.clear()) })

function newClient() {
  const client = createQueryClient()
  clients.push(client)
  return client
}

/** A list on screen that the server answers with `read()`. */
async function shown(client: QueryClient, queryKey: QueryKey, read: () => unknown) {
  const queryFn = vi.fn(() => Promise.resolve(read()))
  const release = new QueryObserver(client, { queryKey, queryFn }).subscribe(() => undefined)
  await vi.waitFor(() => expect(client.getQueryData(queryKey)).toBeDefined())
  return { queryFn, release }
}

/** The list is looked at just after the object's answer arrived. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0))

const ticket = (title: string) => ({ id: 't1', key: 'PFI-1', title })
const saved = (kind: string, targetId: string, title: string | null) => [{ kind, targetId, title }]

describe('lists that show a title (Saved, Later, Recent visits, pins)', () => {
  it.each([
    ['Saved', queryKeys.favorites('w'), (title: string) => saved('TICKET', 't1', `PFI-1 ${title}`)],
    ['Later', queryKeys.later('w', 'ACTIVE'), (title: string) => saved('TICKET', 't1', `PFI-1 ${title}`)],
    ['Recent visits', queryKeys.recentVisits('w'), (title: string) => ({ items: saved('TICKET', 't1', `PFI-1 ${title}`), nextCursor: null })],
    ['Project pins', queryKeys.projectPins('p'), (title: string) => ({ canManage: true, pins: [{ kind: 'TICKET', ticket: ticket(title), doc: null }] })],
  ])('%s is read again when it names a Ticket by an older title', async (_name, key, list) => {
    const client = newClient()
    let title = 'old'
    const { queryFn } = await shown(client, key, () => list(title))
    client.setQueryData(queryKeys.ticket('t1'), ticket('old'))
    title = 'new'
    client.setQueryData(queryKeys.ticket('t1'), ticket('new'))
    await vi.waitFor(() => expect(client.getQueryData(key)).toEqual(list('new')))
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it('takes a Doc’s title the same way, also from a read', async () => {
    const client = newClient()
    let title = 'old'
    const favorites = await shown(client, queryKeys.favorites('w'), () => saved('DOC', 'd1', title))
    const pins = await shown(client, queryKeys.projectPins('p'), () => ({ canManage: true, pins: [{ kind: 'DOC', ticket: null, doc: { id: 'd1', title } }] }))
    title = 'new'
    await client.fetchQuery({ queryKey: queryKeys.doc('d1'), queryFn: () => Promise.resolve({ id: 'd1', title: 'new' }) })
    await vi.waitFor(() => expect(client.getQueryData(queryKeys.favorites('w'))).toEqual(saved('DOC', 'd1', 'new')))
    await vi.waitFor(() => expect(favorites.queryFn).toHaveBeenCalledTimes(2))
    expect(pins.queryFn).toHaveBeenCalledTimes(2)
  })

  it('reads nothing when no list names it by another title', async () => {
    const client = newClient()
    const lists = [
      await shown(client, queryKeys.favorites('w'), () => [...saved('TICKET', 't1', 'PFI-1 same'), ...saved('TICKET', 't2', 'PFI-2 other'), ...saved('PROJECT', 't1', 'a Project'), ...saved('TICKET', 't1', null)]),
      await shown(client, queryKeys.later('w', 'ACTIVE'), () => []),
    ]
    client.setQueryData(queryKeys.ticket('t1'), ticket('same'))
    client.setQueryData(queryKeys.doc('d1'), { id: 'd1', title: 'a page' })
    await settled()
    lists.forEach(({ queryFn }) => expect(queryFn).toHaveBeenCalledTimes(1))
  })

  it('leaves a list alone that the writer of the change already reads again', async () => {
    const client = newClient()
    let title = 'old'
    const { queryFn } = await shown(client, queryKeys.favorites('w'), () => saved('TICKET', 't1', `PFI-1 ${title}`))
    title = 'new'
    client.setQueryData(queryKeys.ticket('t1'), ticket('new'))
    void client.invalidateQueries({ queryKey: queryKeys.favorites('w') })
    await settled()
    expect(queryFn).toHaveBeenCalledTimes(2)
  })

  it('marks a list no screen shows, without reading it', async () => {
    const client = newClient()
    const { queryFn, release } = await shown(client, queryKeys.favorites('w'), () => saved('TICKET', 't1', 'PFI-1 old'))
    release()
    client.setQueryData(queryKeys.ticket('t1'), ticket('new'))
    await settled()
    expect(client.getQueryState(queryKeys.favorites('w'))?.isInvalidated).toBe(true)
    expect(queryFn).toHaveBeenCalledTimes(1)
  })
})
