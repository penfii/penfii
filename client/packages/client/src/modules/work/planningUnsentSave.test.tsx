import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

// PFI-241: the block of unsaved text follows what is noted. A goal save still on the way when access ends takes its
// text off that block when it succeeds, and leaves it there when it is refused; a text never sent stays.
const api = vi.hoisted(() => ({ getProjectPlanning: vi.fn(), updateSprint: vi.fn(), getSpace: vi.fn(), getProjectBoard: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { forgetUnsent } from '../../app/unsent'
import { queryKeys } from '../../data/queryKeys'
import { renderWithProviders } from '../../test/renderWithProviders'
import { PlanningPage } from './PlanningPage'

const sprint = { id: 's1', projectId: 'p', name: 'Sprint 1', goal: null, state: 'PLANNED', startsOn: '2026-11-02', endsOn: '2026-11-13', version: 2, startedAt: null, endedAt: null }
const refusal = () => new ApiError(404, 'not_found', 'gone')

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  forgetUnsent()
  api.getProjectPlanning.mockResolvedValue({ canManage: true, sprints: [sprint], milestones: [] })
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
  api.getProjectBoard.mockReturnValue(new Promise(() => undefined))
})
afterEach(() => {
  cleanup()
  localStorage.clear()
})

/** A goal typed, then the plan refused while the editor is open; with `send`, its save is on the way by then. */
async function refusedWhileWriting(send: boolean) {
  const answer: { succeed?: () => void; refuse?: () => void } = {}
  api.updateSprint.mockReturnValue(new Promise((resolve, reject) => {
    answer.succeed = () => resolve(sprint)
    answer.refuse = () => reject(refusal())
  }))
  const { client } = renderWithProviders(<PlanningPage projectId="p" workspaceId="w" />, { route: '/' })
  fireEvent.click(await screen.findByRole('button', { name: 'Edit goal' }))
  // The editor is loaded on demand.
  const box = await waitFor(() => { const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea'); expect(found).toBeTruthy(); return found! })
  fireEvent.input(box, { target: { value: 'ship it' } })
  if (send) {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateSprint).toHaveBeenCalled())
  }
  api.getProjectPlanning.mockRejectedValue(refusal())
  await act(async () => { await client.refetchQueries({ queryKey: queryKeys.projectPlanning('p') }) })
  await screen.findByRole('heading', { name: 'Unsaved Sprint or Milestone text' })
  return answer
}

const block = () => screen.queryByDisplayValue('ship it')

describe('unsaved planning text when access ends', () => {
  it('goes once the save on the way succeeds', async () => {
    const answer = await refusedWhileWriting(true)
    expect(block()).toBeTruthy()
    await act(async () => { answer.succeed!() })
    await waitFor(() => expect(block()).toBeNull())
    expect(screen.queryByRole('heading', { name: 'Unsaved Sprint or Milestone text' })).toBeNull()
  })

  it('stays when the save on the way is refused', async () => {
    const answer = await refusedWhileWriting(true)
    await act(async () => { answer.refuse!() })
    expect(block()).toBeTruthy()
  })

  it('stays when it was never sent', async () => {
    await refusedWhileWriting(false)
    expect(block()).toBeTruthy()
  })
})
