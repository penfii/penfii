import { StrictMode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fixtureBoard } from './testFixtures'

// Every request stays pending: only the open state of the Workflow button is under test.
vi.mock('../../api', () => ({ api: new Proxy({}, { get: () => () => new Promise(() => undefined) }) }))

import { I18nProvider } from '../../i18n/I18nProvider'
import { WorkflowButton, WorkflowUiProvider } from './workflowUi'

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(cleanup)

let keys = 0
function mount(strict: boolean) {
  // A location key is consumed once per page load, so each render gets its own.
  const key = `k${String((keys += 1))}`
  const tree = (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <I18nProvider>
        <MemoryRouter initialEntries={[{ pathname: '/', key, state: { openWorkflow: 'p' } }]}>
          <WorkflowUiProvider projectId="p" canManage>
            <WorkflowButton projectId="p" board={fixtureBoard([])} />
          </WorkflowUiProvider>
        </MemoryRouter>
      </I18nProvider>
    </QueryClientProvider>
  )
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}

describe('"Open workflow" from Project settings', () => {
  it('opens the Workflow once', async () => {
    mount(false)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Workflow/ }).getAttribute('aria-expanded')).toBe('true'))
  })

  it('opens it under React StrictMode too, where every effect runs twice on mount', async () => {
    mount(true)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Workflow/ }).getAttribute('aria-expanded')).toBe('true'))
  })
})
