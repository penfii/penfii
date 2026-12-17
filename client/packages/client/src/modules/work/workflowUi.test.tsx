import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureBoard } from './testFixtures'

const api = vi.hoisted(() => ({ getProjectWorkflow: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { WorkflowButton, WorkflowUiProvider } from './workflowUi'

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getProjectWorkflow.mockResolvedValue({ projectId: 'p', version: 3, mode: 'CONTROLLED', states: [], transitions: [{ id: 't1' }, { id: 't2' }], canManage: true, draft: null })
})
afterEach(cleanup)

function mount(canManage: boolean) {
  const board = { ...fixtureBoard([]), canManageWorkflow: canManage }
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <MemoryRouter initialEntries={['/w/w/projects/p/work?d=1&cat=DONE']}>
          <Routes>
            <Route
              path="/w/:workspaceId/projects/:projectId/work"
              element={<WorkflowUiProvider projectId="p" canManage={canManage}><WorkflowButton projectId="p" board={board} /></WorkflowUiProvider>}
            />
            <Route path="/w/:workspaceId/projects/:projectId/workflow" element={<p>editor</p>} />
          </Routes>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>,
  )
}

describe('the Board\'s Workflow button (PFI-126)', () => {
  it('opens a summary with the mode, the states and the number of transitions, and edits nothing in place', async () => {
    mount(true)
    fireEvent.click(screen.getByRole('button', { name: /^Workflow/ }))
    expect(await screen.findByText(/2 transition\(s\)/)).toBeTruthy()
    expect(screen.getByText('Controlled')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('link', { name: /Edit workflow/ }).getAttribute('href')).toBe('/w/w/projects/p/workflow')
  })

  it('offers "View workflow" to someone who cannot manage it', async () => {
    mount(false)
    fireEvent.click(screen.getByRole('button', { name: /^Workflow/ }))
    await waitFor(() => expect(screen.getByRole('link', { name: /View workflow/ })).toBeTruthy())
    expect(screen.queryByRole('link', { name: /Edit workflow/ })).toBeNull()
  })
})
