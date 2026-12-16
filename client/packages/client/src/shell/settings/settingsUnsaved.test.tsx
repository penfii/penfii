import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Route, RouterProvider, Routes, createMemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listWorkspaces: vi.fn(), me: vi.fn(), listPeople: vi.fn(), updateProfile: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SettingsHost } from '../../app/SettingsHost'
import { I18nProvider } from '../../i18n/I18nProvider'
import { SettingsModal } from './SettingsModal'
import { useOpenSettings } from './useOpenSettings'

// PFI-082 #5: unsaved changes in a settings page are asked about on every way out of the modal (Esc, close, another
// category), with Keep editing, Save and leave, and Discard and leave. The profile page is the settings page with a form.
HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open') }

const me = { id: 'u1', email: 'a@x', displayName: 'Alice', jobTitle: null, timeZone: 'UTC', statusEmoji: null, statusText: null, statusClearAt: null, hasAvatar: false }

function Work() {
  const open = useOpenSettings('w')
  return <button type="button" onClick={() => open('')}>open settings</button>
}
function Where() {
  return <output aria-label="where">{useLocation().pathname}</output>
}
function Harness() {
  useNavigate()
  return (
    <>
      <Where />
      <SettingsHost renderModal={(workspaceId) => <SettingsModal workspaceId={workspaceId} />}>
        <Routes>
          <Route path="/w/:workspaceId/docs" element={<Work />} />
          <Route path="/w/:workspaceId" element={<p>workspace home</p>} />
        </Routes>
      </SettingsHost>
    </>
  )
}

function mount() {
  const router = createMemoryRouter([{ path: '*', element: <Harness /> }], { initialEntries: ['/w/w/docs'] })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><I18nProvider><RouterProvider router={router} /></I18nProvider></QueryClientProvider>)
}

const where = () => screen.getByLabelText('where').textContent
const settings = () => screen.getAllByRole('dialog').find((dialog) => dialog.querySelector('.settings-modal'))!
/** The question, while it is open: a dialog of its own name (it is drawn inside the settings dialog, which holds its text too). */
const question = () => [...document.querySelectorAll<HTMLElement>('dialog[open]')].find((dialog) => dialog.getAttribute('aria-labelledby') && document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent === 'You have unsaved changes')

async function editName() {
  mount()
  fireEvent.click(screen.getByText('open settings'))
  const name = await screen.findByLabelText(/Display name/)
  fireEvent.change(name, { target: { value: 'Alice B' } })
  return name as HTMLInputElement
}
const escape = () => fireEvent(settings().closest('dialog') ?? settings(), new Event('cancel', { cancelable: true }))

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  for (const fn of Object.values(api)) fn.mockReset()
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
  api.me.mockResolvedValue(me)
  api.listPeople.mockResolvedValue([])
  api.updateProfile.mockResolvedValue(undefined)
})
afterEach(cleanup)

describe('settings modal with unsaved changes (PFI-082 #5)', () => {
  it('asks before Esc closes it; Keep editing stays with the change', async () => {
    const name = await editName()
    escape()
    const ask = await waitFor(() => { const found = question(); expect(found).toBeTruthy(); return found! })
    expect(within(ask).getByRole('button', { name: 'Keep editing' })).toBeTruthy()
    expect(within(ask).getByRole('button', { name: 'Save and leave' })).toBeTruthy()
    expect(within(ask).getByRole('button', { name: 'Discard and leave' })).toBeTruthy()
    fireEvent.click(within(ask).getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(question()).toBeUndefined())
    expect(where()).toBe('/w/w/settings')
    expect(name.value).toBe('Alice B')
    expect(api.updateProfile).not.toHaveBeenCalled()
  })

  it('Save and leave saves the change and then closes the modal', async () => {
    await editName()
    escape()
    const ask = await waitFor(() => { const found = question(); expect(found).toBeTruthy(); return found! })
    fireEvent.click(within(ask).getByRole('button', { name: 'Save and leave' }))
    await waitFor(() => expect(where()).toBe('/w/w/docs'))
    expect(api.updateProfile).toHaveBeenCalledWith(expect.objectContaining({ displayName: 'Alice B' }))
  })

  it('a save that fails keeps the modal open with the change', async () => {
    api.updateProfile.mockRejectedValue(new Error('offline'))
    const name = await editName()
    escape()
    const ask = await waitFor(() => { const found = question(); expect(found).toBeTruthy(); return found! })
    fireEvent.click(within(ask).getByRole('button', { name: 'Save and leave' }))
    await waitFor(() => expect(api.updateProfile).toHaveBeenCalled())
    await waitFor(() => expect(question()).toBeUndefined())
    expect(where()).toBe('/w/w/settings')
    expect(name.value).toBe('Alice B')
  })

  it('Discard and leave goes without saving; choosing another category is asked about too', async () => {
    await editName()
    fireEvent.click(within(settings()).getByRole('link', { name: 'Notifications' }))
    const ask = await waitFor(() => { const found = question(); expect(found).toBeTruthy(); return found! })
    expect(where()).toBe('/w/w/settings')
    fireEvent.click(within(ask).getByRole('button', { name: 'Discard and leave' }))
    await waitFor(() => expect(where()).toBe('/w/w/settings/notifications'))
    expect(api.updateProfile).not.toHaveBeenCalled()
  })

  it('without a change, Esc closes at once', async () => {
    mount()
    fireEvent.click(screen.getByText('open settings'))
    await screen.findByLabelText(/Display name/)
    escape()
    await waitFor(() => expect(where()).toBe('/w/w/docs'))
    expect(question()).toBeUndefined()
  })
})
