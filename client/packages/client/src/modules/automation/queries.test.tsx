import { act, cleanup, screen, waitFor } from '@testing-library/react'
import { QueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The screens' reads are the real api client over a stubbed network, so that what reaches `fetch` is what is checked.
vi.mock('../../api', async () => {
  const { createPenfiiClient } = await import('@penfii/api-client')
  return {
    api: {
      ...createPenfiiClient(),
      getSpace: vi.fn().mockResolvedValue({ teams: [], projects: [{ id: 'p1', name: 'Alpha', teamIds: [], canManage: true }], channels: [], dms: [] }),
      listWorkspaces: vi.fn().mockResolvedValue([{ id: 'w', name: 'W', role: 'OWNER' }]),
      me: vi.fn().mockResolvedValue({ id: 'u', displayName: 'Mina', timeZone: null }),
    },
  }
})

import { Route, Routes } from 'react-router'
import { heldNetwork } from '../../test/heldNetwork'
import { renderWithProviders } from '../../test/renderWithProviders'
import { AutomationScreen } from './AutomationScreen'
import { ProjectAutomationCard } from './ProjectAutomationCard'
import { RunLog } from './RunHistory'
import { automationQueries } from './queries'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes('/runs') ? { runs: [], nextCursor: null } : { rules: [] }), { status: 200 })))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const ruleListKeys = (cache: QueryClient) => cache.getQueryCache().getAll().map((query) => query.queryKey).filter((key) => key[0] === 'automation-rules')
const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/automation/rules'))

// One list of rules has one key, whoever reads it: a save that invalidates it reaches every screen, and two screens that ask
// the same question share the answer.
describe('the keys of the rule list', () => {
  it.each([
    ['the Project card', () => <ProjectAutomationCard workspaceId="w" projectId="p1" />, '/', ['p1', '', ''], '?projectId=p1'],
    ['the run log', () => <RunLog workspaceId="w" />, '/', ['', '', ''], ''],
  ])('%s', async (_name, ui, route, filters, query) => {
    const cache = client()
    renderWithProviders(ui(), { route, client: cache })
    await waitFor(() => expect(asked()).toHaveLength(1))
    expect(ruleListKeys(cache)).toEqual([['automation-rules', 'w', ...filters]])
    expect(asked()[0]).toBe(`/v1/workspaces/w/automation/rules${query}`)
  })

  it.each([
    ['the list, unfiltered', '/w/w/automation', ['', '', ''], ''],
    ['the list, filtered', '/w/w/automation?project=p1&state=DRAFT&q=esc', ['p1', 'DRAFT', 'esc'], '?projectId=p1&state=DRAFT&q=esc'],
  ])('%s', async (_name, route, filters, query) => {
    const cache = client()
    renderWithProviders(<Routes><Route path="/w/:workspaceId/automation" element={<AutomationScreen />} /></Routes>, { route, client: cache })
    await waitFor(() => expect(asked().length).toBeGreaterThan(0))
    expect(ruleListKeys(cache)).toContainEqual(['automation-rules', 'w', ...filters])
    expect(asked()).toContain(`/v1/workspaces/w/automation/rules${query}`)
  })
})

describe('a read nothing waits for any more', () => {
  const from = () => undefined
  it.each([
    ['the rule list', automationQueries.rules('w', { q: 'a' })],
    ['a rule', automationQueries.rule('r1')],
    ['the runs of a rule', automationQueries.runs('r1', '', '', from)],
    ['the runs of the Workspace', automationQueries.workspaceRuns('w', '', '', '', from)],
    ['the steps of a run', automationQueries.run('x')],
    ['a Ticket search', automationQueries.ticketSearch('w', 'ab')],
    ['the templates', automationQueries.templates()],
    ['the owner candidates', automationQueries.ownerCandidates('w', '', 'a')],
    ['the rules run by hand', automationQueries.manual('p1')],
  ])('is aborted: %s', async (_name, options) => {
    const sent = heldNetwork()
    const cache = client()
    const read = cache.fetchQuery(options as ReturnType<typeof automationQueries.rule>).catch(() => 'cancelled')
    await waitFor(() => expect(sent).toHaveLength(1))
    await cache.cancelQueries({ queryKey: options.queryKey })
    expect(sent[0]!.signal.aborted).toBe(true)
    expect(await read).toBe('cancelled')
  })

  const rule = { id: 'r1', workspaceId: 'w', scopeKind: 'PROJECT', projectId: 'p1', name: 'Escalate', description: null, ownerUserId: 'u', ownerName: 'Owner', state: 'DRAFT', suspendedReason: null, suspendedTarget: null, activeVersionNo: null, triggerKind: 'EVENT', draftRevision: 1, hasUnpublishedChanges: false, recentProblems: { count: 0, windowDays: 7, since: '2026-12-02T00:00:00Z', latestAt: null, lastFinishedState: null }, updatedAt: '2026-12-09T00:00:00Z' }

  it('leaves the list on screen and says nothing when a newer read takes its place', async () => {
    const sent = heldNetwork()
    const cache = client()
    renderWithProviders(<Routes><Route path="/w/:workspaceId/automation" element={<AutomationScreen />} /></Routes>, { route: '/w/w/automation', client: cache })
    await waitFor(() => expect(sent).toHaveLength(1))
    await act(async () => sent[0]!.answer({ rules: [rule] }))
    await screen.findByText('Escalate')
    const list = automationQueries.rules('w').queryKey
    await act(async () => { void cache.invalidateQueries({ queryKey: list }) })
    await act(async () => { void cache.invalidateQueries({ queryKey: list }) })
    await waitFor(() => expect(sent).toHaveLength(3))
    expect([sent[1]!.signal.aborted, sent[2]!.signal.aborted]).toEqual([true, false])
    expect(screen.getByText('Escalate')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => sent[2]!.answer({ rules: [{ ...rule, name: 'Escalate later' }] }))
    await screen.findByText('Escalate later')
  })

  it('keeps what was read when the screen is left while it is read again', async () => {
    const sent = heldNetwork()
    const cache = client()
    const view = renderWithProviders(<RunLog workspaceId="w" />, { route: '/', client: cache })
    await waitFor(() => expect(sent).toHaveLength(2))
    await act(async () => { for (const read of sent) read.answer(read.url.includes('/runs') ? { runs: [], nextCursor: null } : { rules: [rule] }) })
    const runs = automationQueries.workspaceRuns('w', '', '', '', () => undefined).queryKey
    await act(async () => { void cache.invalidateQueries({ queryKey: runs }) })
    await waitFor(() => expect(sent).toHaveLength(3))
    view.unmount()
    expect(sent[2]!.signal.aborted).toBe(true)
    await waitFor(() => expect(cache.getQueryState(runs)).toMatchObject({ status: 'success', fetchStatus: 'idle', error: null, data: { runs: [] } }))
  })
})
