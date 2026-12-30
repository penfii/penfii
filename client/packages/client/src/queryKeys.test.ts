import { QueryClient, QueryObserver, partialMatchKey } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'

vi.mock('./api', () => ({ api: { getDocTree: vi.fn(async () => []) } }))

import { api } from './api'
import { runProjectRestore } from './data/projectRestore'
import { queries } from './data/queries'
import { queryKeys } from './data/queryKeys'

describe('query keys', () => {
  it('builds every per-id key under the prefix used to invalidate it', () => {
    const { all } = queryKeys
    const pairs: Array<[readonly unknown[], readonly unknown[]]> = [
      [all.space, queryKeys.space('w')],
      [all.ticket, queryKeys.ticket('t')],
      [all.ticketChildren, queryKeys.ticketChildren('t')],
      [all.ticketDependencies, queryKeys.ticketDependencies('t')],
      [all.ticketRevisions('t'), queryKeys.ticketRevision('t', 3)],
      [all.scopeDataset, queryKeys.scopeDataset('w', { kind: 'WORKSPACE' }, 'ALL', [])],
      [all.sprintResults, queryKeys.sprintResults('s')],
      [all.sprintReport, queryKeys.sprintReport('s')],
      [all.favorites, queryKeys.favorites('w')],
      [all.later, queryKeys.later('w', 'ACTIVE')],
      [all.inbox, queryKeys.inbox('w', 'all', 'all')],
      [all.inboxUnread, queryKeys.inboxUnread('w')],
      [all.docTree('w'), queryKeys.docTree('w', 'p')],
      [all.recentVisits('w'), queryKeys.recentVisits('w', 'TICKET', 5)],
      [all.adminAudit('w'), queryKeys.adminAudit('w', '')],
      [queryKeys.me, queryKeys.sessions],
    ]
    for (const [prefix, key] of pairs) expect(partialMatchKey(key, prefix)).toBe(true)
  })

  it('keeps kinds that share a word apart', () => {
    expect(partialMatchKey(queryKeys.ticketChildren('t'), queryKeys.all.ticket)).toBe(false)
    expect(partialMatchKey(queryKeys.inboxUnread('w'), queryKeys.all.inbox)).toBe(false)
    expect(partialMatchKey(queryKeys.docTree('other'), queryKeys.all.docTree('w'))).toBe(false)
  })

  it('gives the shared definitions the same keys the invalidations use', () => {
    expect(queries.space('w').queryKey).toEqual(queryKeys.space('w'))
    expect(queries.projectWorkflow('p').queryKey).toEqual(queryKeys.projectWorkflow('p'))
    expect(queries.scopeDataset('w', { kind: 'TEAM', teamId: 'tm' }, 'ASSIGNED', ['a', 'b']).queryKey).toEqual(queryKeys.scopeDataset('w', { kind: 'TEAM', teamId: 'tm' }, 'ASSIGNED', ['a', 'b']))
    expect(queries.docTree('w').queryKey).toEqual(queryKeys.docTree('w', null))
  })

  it('marks only the matching entries stale', async () => {
    const client = new QueryClient()
    for (const key of [queryKeys.ticket('a'), queryKeys.ticket('b'), queryKeys.ticketChildren('a'), queryKeys.space('w')]) client.setQueryData(key, {})
    await client.invalidateQueries({ queryKey: queryKeys.all.ticket })
    const stale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated
    expect(stale(queryKeys.ticket('a'))).toBe(true)
    expect(stale(queryKeys.ticket('b'))).toBe(true)
    expect(stale(queryKeys.ticketChildren('a'))).toBe(false)
    expect(stale(queryKeys.space('w'))).toBe(false)
  })

  it('shares the shell Space with a late observer and still refetches it on invalidation', async () => {
    const client = new QueryClient()
    const queryFn = vi.fn(async () => ({ projects: [], teams: [], channels: [], dms: [] }))
    const options = { ...queries.space('w'), queryFn }
    await client.fetchQuery(options)
    const stopShell = new QueryObserver(client, options).subscribe(() => {})
    await client.refetchQueries({ queryKey: options.queryKey }, { cancelRefetch: false })
    expect(queryFn).toHaveBeenCalledTimes(2)

    const stopPanel = new QueryObserver(client, options).subscribe(() => {})
    expect(queryFn).toHaveBeenCalledTimes(2)
    await client.invalidateQueries({ queryKey: options.queryKey })
    expect(queryFn).toHaveBeenCalledTimes(3)
    stopPanel()
    stopShell()
  })

  it('lists a page made meanwhile for a list that mounts while a screen that left still holds the Workspace Docs tree, with one read, and shares a watched Project tree unless it was marked old (PFI-176, PFI-344)', async () => {
    const client = new QueryClient()
    const getDocTree = vi.mocked(api.getDocTree)
    const nodes = (...ids: string[]) => ids.map((id) => ({ id })) as unknown as Awaited<ReturnType<typeof api.getDocTree>>
    getDocTree.mockResolvedValue(nodes('old'))
    // The Doc home loaded the Workspace tree; the Docs list mounts before the Doc home has gone.
    await client.fetchQuery(queries.docTree('w'))
    const home = new QueryObserver(client, queries.docTree('w')).subscribe(() => {})
    await vi.waitFor(() => expect(client.isFetching()).toBe(0))
    // A page was made and its notice has only marked the tree so far: the list reads it.
    getDocTree.mockClear().mockResolvedValue(nodes('old', 'made'))
    await client.invalidateQueries({ queryKey: queryKeys.docTree('w'), refetchType: 'none' })
    const list = new QueryObserver(client, queries.docTree('w'))
    const stopList = list.subscribe(() => {})
    await vi.waitFor(() => expect(list.getCurrentResult().data).toEqual(nodes('old', 'made')))
    // A page made after the list is there: the notice reads once for both.
    getDocTree.mockResolvedValue(nodes('old', 'made', 'later'))
    await client.invalidateQueries({ queryKey: queryKeys.docTree('w') })
    expect(list.getCurrentResult().data).toEqual(nodes('old', 'made', 'later'))
    expect(getDocTree).toHaveBeenCalledTimes(2)
    getDocTree.mockReset().mockResolvedValue([])
    stopList()
    home()

    // A Project's side list watches its tree: a list mounting later shares the answer, a read marked old is read again.
    await client.fetchQuery(queries.docTree('w', 'p'))
    const side = new QueryObserver(client, queries.docTree('w', 'p')).subscribe(() => {})
    await vi.waitFor(() => expect(client.isFetching()).toBe(0))
    getDocTree.mockClear()
    const late = new QueryObserver(client, queries.docTree('w', 'p')).subscribe(() => {})
    expect(getDocTree).not.toHaveBeenCalled()
    late()
    await client.invalidateQueries({ queryKey: queryKeys.docTree('w', 'p'), refetchType: 'none' })
    const later = new QueryObserver(client, queries.docTree('w', 'p')).subscribe(() => {})
    await vi.waitFor(() => expect(getDocTree).toHaveBeenCalledTimes(1))
    later()
    side()
  })

  it('waits for a local restore response before reading the reopened project tree', async () => {
    const client = new QueryClient()
    let receive!: () => void
    const response = new Promise<void>((resolve) => { receive = resolve })
    const restore = runProjectRestore(client, 'restoring', () => response)
    const projectTree = client.fetchQuery(queries.docTree('w', 'restoring'))
    await client.fetchQuery(queries.docTree('w', 'other'))
    expect(api.getDocTree).toHaveBeenCalledWith('w', 'other')
    expect(api.getDocTree).not.toHaveBeenCalledWith('w', 'restoring')

    receive()
    await restore
    await projectTree
    expect(api.getDocTree).toHaveBeenCalledWith('w', 'restoring')
  })
})

describe('query keys live in queryKeys.ts', () => {
  it('has no screen writing a key of its own, which no test of the keys would protect', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    // A file URL's pathname is not a path on Windows (/C:/…, %20 for a space); fileURLToPath is.
    const root = path.dirname(fileURLToPath(import.meta.url))
    const found: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && entry.name !== 'queryKeys.ts') {
          const text = fs.readFileSync(full, 'utf8')
          if (/queryKey:\s*\[\s*['"`]/.test(text) || /\bKEY\s*=\s*\[\s*['"`]/.test(text)) found.push(path.relative(root, full))
        }
      }
    }
    walk(root)
    expect(found).toEqual([])
  })
})
