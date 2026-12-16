import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'

const api = vi.hoisted(() => ({ getSpace: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { ChooseProjectPanel } from './ChooseProjectPanel'

const project = (id: string, name: string, canEdit: boolean) => ({ id, name, teamIds: [], participating: true, canEdit })

function panel() {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/w/w1/c/c1']}>
        <I18nProvider>
          <Routes><Route path="/w/:workspaceId/c/:conversationId" element={<ChooseProjectPanel onChoose={() => undefined} onClose={() => undefined} />} /></Routes>
        </I18nProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => { api.getSpace.mockReset() })
afterEach(cleanup)

describe('the Project picker for a Ticket made from a message', () => {
  it('offers Projects the person may create in, and shows a view-only one with its reason and cannot be chosen', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [project('p1', 'Editable', true), project('p2', 'Reading', false)], channels: [], dms: [] })
    panel()
    const select = await screen.findByRole('combobox')
    expect((screen.getByRole('option', { name: 'Editable' }) as HTMLOptionElement).disabled).toBe(false)
    const reading = screen.getByRole('option', { name: 'Reading (view only)' }) as HTMLOptionElement
    expect(reading.disabled).toBe(true)
    expect(select).toBeTruthy()
  })

  it('says why when every Project is view-only, instead of offering them', async () => {
    api.getSpace.mockResolvedValue({ teams: [], projects: [project('p2', 'Reading', false)], channels: [], dms: [] })
    panel()
    expect(await screen.findByText(/creating a Ticket needs the Editor role/)).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
  })
})
