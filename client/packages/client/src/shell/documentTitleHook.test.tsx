import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ getSpace: vi.fn() }))
vi.mock('../api', () => ({ api }))

import { useDocumentTitle } from './documentTitle'
import { renderWithProviders } from '../test/renderWithProviders'

function Shell() {
  const [workspace, setWorkspace] = useState<string | null>('Acme')
  useDocumentTitle('w', workspace, 'Home')
  return (
    <>
      <button type="button" onClick={() => setWorkspace('Acme Korea')}>rename</button>
      <button type="button" onClick={() => setWorkspace(null)}>unknown</button>
    </>
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpace.mockResolvedValue({ teams: [], projects: [], channels: [], dms: [] })
})
afterEach(cleanup)

// PFI-154: the tab names the real Workspace first, follows a rename, and never keeps a name the shell no longer has.
describe('the tab title follows the Workspace', () => {
  it('names the Workspace first, follows a rename, and drops a name that cannot be resolved', async () => {
    renderWithProviders(<Shell />, { route: '/w/w' })
    await act(async () => { await Promise.resolve() })
    expect(document.title).toBe('Acme – Home – Penfii')
    fireEvent.click(screen.getByRole('button', { name: 'rename' }))
    expect(document.title).toBe('Acme Korea – Home – Penfii')
    fireEvent.click(screen.getByRole('button', { name: 'unknown' }))
    expect(document.title).toBe('Home – Penfii')
  })

  it('gives the plain app name back when the shell is left', async () => {
    const view = renderWithProviders(<Shell />, { route: '/w/w' })
    await act(async () => { await Promise.resolve() })
    view.unmount()
    expect(document.title).toBe('Penfii')
  })
})
