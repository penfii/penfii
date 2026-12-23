import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// What a row does not answer is refused: the screen holds nothing of it.
const server = vi.hoisted(() => ({ answers: {} as Record<string, unknown> }))
vi.mock('../api', async () => {
  const { ApiError } = await import('@penfii/api-client')
  return {
    api: new Proxy({}, {
      get: (_target, name: string) => () => (name in server.answers ? Promise.resolve(server.answers[name]) : Promise.reject(new ApiError(403, 'forbidden', 'forbidden'))),
    }),
  }
})

import { ChannelWebhooksButton } from '../modules/conversations/ChannelWebhooks'
import { RunHistory } from '../modules/automation/RunHistory'
import { TeamArchiveSection } from '../modules/spaces/TeamArchiveSection'
import { renderWithProviders } from '../test/renderWithProviders'
import { AllTeams } from './AllTeams'
import { HomePage } from './HomePage'
import { ProjectsPage } from './ProjectsPage'
import { TeamsNav } from './TeamsNav'

const space = { teams: [], channels: [], dms: [], projects: [{ id: 'p', workspaceId: 'w', name: 'Mine', teamIds: [], participating: true }] }
const run = { id: 'r1', ruleId: 'rule', ruleName: 'Rule', state: 'SUCCEEDED', targetTicketKey: 'PFI-1', createdAt: '2026-11-04T00:00:00Z', triggerKind: 'MANUAL' }

type Row = {
  name: string
  ui: ReactElement
  route: string
  path: string
  answers?: Record<string, unknown>
  act?: () => Promise<unknown>
  /** What the screen must not claim about what it could not read. */
  claims: RegExp
}
const press = (name: string) => async () => fireEvent.click(await screen.findByRole('button', { name }))

const rows: Row[] = [
  { name: 'Home: recent Docs, chats and Projects', ui: <HomePage />, route: '/w/w', path: '/w/:workspaceId', claims: /Nothing yet/ },
  { name: 'Project overview counts', ui: <ProjectsPage />, route: '/w/w/projects/p', path: '/w/:workspaceId/projects/:projectId', answers: { getSpace: space, me: { id: 'u1' } }, claims: /0%/ },
  { name: 'Teams in the side list', ui: <TeamsNav workspaceId="w" />, route: '/w/w', path: '/w/:workspaceId', answers: { getSpace: space, me: { id: 'u1' }, getFavorites: [] }, claims: /You are not on a team/ },
  { name: 'All teams', ui: <AllTeams />, route: '/w/w', path: '/w/:workspaceId', answers: { me: { id: 'u1' } }, claims: /There is no team yet|0 of 0/ },
  { name: 'Channel webhooks', ui: <ChannelWebhooksButton channelId="c" />, route: '/w/w', path: '/w/:workspaceId', act: press('Manage webhooks'), claims: /This channel has no webhooks/ },
  { name: 'steps of a run', ui: <RunHistory ruleId="rule" />, route: '/w/w', path: '/w/:workspaceId', answers: { listAutomationRuns: { runs: [run] } }, act: press('Steps'), claims: /Loading/ },
  { name: 'pending invitations of a Team being archived', ui: <TeamArchiveSection workspaceId="w" team={{ id: 't', workspaceId: 'w', name: 'Design' } as never} canArchive channelCount={0} memberCount={0} />, route: '/w/w', path: '/w/:workspaceId', answers: { getTeamProjects: [] }, act: press('Archive'), claims: /0 pending invitations/ },
]

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute('open') }
})
afterEach(cleanup)

describe('main content that could not be read (PFI-241)', () => {
  it.each(rows)('$name: says the failure instead of "nothing here" or loading', async ({ ui, route, path, answers, act, claims }) => {
    server.answers = answers ?? {}
    renderWithProviders(ui, { route, path })
    await act?.()
    await waitFor(() => expect(screen.queryAllByRole('alert', { hidden: true }).length).toBeGreaterThan(0))
    await waitFor(() => expect(document.body.textContent).not.toMatch(claims))
  })
})
