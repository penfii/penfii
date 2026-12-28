import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ updateTeam: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { TeamInfoForm } from './TeamInfoForm'
import { renderWithProviders } from '../../test/renderWithProviders'

const team = (description: string | null) => ({ id: 't1', workspaceId: 'w', name: 'Platform', archivedAt: null, description, departmentId: null })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.updateTeam.mockResolvedValue(undefined)
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

/** The real editor, not the read-only box shown while it loads. */
async function editor() {
  return waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')
    if (!found) throw new Error('editor not loaded')
    return found
  })
}

describe('Team description as the short Markdown field (PFI-106)', () => {
  it('shows the stored text as written and saves the Markdown source unchanged', async () => {
    renderWithProviders(<TeamInfoForm workspaceId="w" team={team('Plain **text** stays')} />)
    const box = await editor()
    expect((box as HTMLTextAreaElement).value).toBe('Plain **text** stays')
    fireEvent.input(box, { target: { value: 'We build *the* platform\n\n- one\n- two' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.updateTeam).toHaveBeenCalledWith('w', 't1', { description: 'We build *the* platform\n\n- one\n- two', expected: { description: 'Plain **text** stays' } }))
  })

  it('clears an empty description to null', async () => {
    renderWithProviders(<TeamInfoForm workspaceId="w" team={team('old')} />)
    const box = await editor()
    fireEvent.input(box, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(api.updateTeam).toHaveBeenCalledWith('w', 't1', { description: null, expected: { description: 'old' } }))
  })

  it('says it is over the 2000-character limit and does not save', async () => {
    renderWithProviders(<TeamInfoForm workspaceId="w" team={team(null)} />)
    const box = await editor()
    expect(document.querySelector('.short-count'), 'a technical guard: no count while within it').toBeNull()
    fireEvent.input(box, { target: { value: '가'.repeat(2001) } })
    expect(document.querySelector('.short-count')?.textContent).toBe('2,001 of 2,000 characters · 1 over the limit, so it cannot be saved. Shorten it by 1.')
    expect((screen.getByRole('button', { name: /^Save/ }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.input(box, { target: { value: '가'.repeat(2000) } })
    await waitFor(() => expect((screen.getByRole('button', { name: /^Save/ }) as HTMLButtonElement).disabled).toBe(false))
  })
})
