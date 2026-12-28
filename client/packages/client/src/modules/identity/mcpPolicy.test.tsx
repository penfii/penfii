import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { createQueryClient } from '../../data/queryClient'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ serverInfo: vi.fn(), listWorkspaces: vi.fn(), mcpPolicy: vi.fn(), setMcpPolicy: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { McpPolicySettings } from './McpPolicySettings'
import { renderWithProviders } from '../../test/renderWithProviders'

const policy = (version: number, allowWrite = true, allowDestructive = false) => ({
  workspaceId: 'w', version, mcpEnabled: true, allowWrite, allowDestructive, allowAdministrative: false, isDefault: version === 0, updatedAt: null,
})
const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement
/** Renders and ticks "irreversible actions" once the person's role allows editing. */
async function editPolicy() {
  renderWithProviders(<McpPolicySettings workspaceId="w" />)
  await screen.findByRole('button', { name: 'Save' })
  fireEvent.click(box('Allow irreversible actions such as delete'))
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.serverInfo.mockReset().mockResolvedValue({ features: ['mcp'] })
  api.listWorkspaces.mockReset().mockResolvedValue([{ id: 'w', role: 'OWNER' }])
  api.mcpPolicy.mockReset().mockResolvedValue(policy(1))
  api.setMcpPolicy.mockReset()
})
afterEach(cleanup)

describe('MCP policy settings', () => {
  it('keeps the choices and says so when someone saved first, and saves over them only on a second save', async () => {
    api.setMcpPolicy.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'stale'))
    api.setMcpPolicy.mockResolvedValue(policy(3, true, true))
    await editPolicy()
    // The other admin turned writes off meanwhile.
    api.mcpPolicy.mockResolvedValue(policy(2, false))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Someone else saved the policy first')
    expect(api.setMcpPolicy.mock.calls[0]![1]).toMatchObject({ expectedVersion: 1, allowDestructive: true })
    expect(box('Allow irreversible actions such as delete').checked).toBe(true)
    expect(box('Allow writes (create and edit)').checked).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.setMcpPolicy).toHaveBeenCalledTimes(2))
    expect(api.setMcpPolicy.mock.calls[1]![1]).toMatchObject({ expectedVersion: 2, allowWrite: true, allowDestructive: true })
    expect(await screen.findByText('Saved')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows the saved policy when asked after a conflict', async () => {
    api.setMcpPolicy.mockRejectedValue(new ApiError(409, 'version_conflict', 'stale'))
    await editPolicy()
    api.mcpPolicy.mockResolvedValue(policy(2, false))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show the saved policy' }))
    expect(box('Allow irreversible actions such as delete').checked).toBe(false)
    expect(box('Allow writes (create and edit)').checked).toBe(false)
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('the policy of a Workspace whose settings may no longer be read (PFI-241)', () => {
  it('shows no checkbox of it, also when a save is answered late', async () => {
    let answer: (value: ReturnType<typeof policy>) => void = () => undefined
    api.setMcpPolicy.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    const client = createQueryClient()
    renderWithProviders(<McpPolicySettings workspaceId="w" />, { client })
    await screen.findByRole('button', { name: 'Save' })
    fireEvent.click(box('Allow irreversible actions such as delete'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.setMcpPolicy).toHaveBeenCalled())
    api.mcpPolicy.mockRejectedValue(new ApiError(403, 'forbidden', 'forbidden'))
    await act(async () => { await client.invalidateQueries({ queryKey: ['mcp-policy'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByRole('checkbox')).toBeNull()
    await act(async () => { answer(policy(2, true, true)); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByRole('checkbox')).toBeNull()
    // Asked again, the answer still on the wire: the copy the checkboxes were drawn from does not come back.
    api.mcpPolicy.mockReturnValue(new Promise(() => undefined))
    await act(async () => { void client.refetchQueries({ queryKey: ['mcp-policy'] }); await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(screen.queryByRole('checkbox')).toBeNull()
  })
})
