import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { useEffect, useRef, useState } from 'react'
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listWorkspaces: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SettingsHost } from '../../app/SettingsHost'
import { renderWithProviders } from '../../test/renderWithProviders'
import { categoryForPath, parseSettingsPath, registerSettingsCategory, settingsCategories } from './registry'
import { SettingsModal } from './SettingsModal'
import { settingsBackgroundOf, useOpenSettings } from './useOpenSettings'

HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', '') }
HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open') }

const ctx = { workspaceId: 'w', isManager: false }

registerSettingsCategory({ id: 't-first', group: 'mine', label: 'settings.inviteLead', path: '/t1', order: 1, component: () => <p>first page</p> })
registerSettingsCategory({ id: 't-second', group: 'mine', label: 'settings.inviteMembers', path: '/t2', order: 2, component: () => <input aria-label="second field" /> })
registerSettingsCategory({ id: 't-admin', group: 'workspace', label: 'menu.dnd', path: '/t-admin', order: 3, component: () => <p>admin page</p> })
registerSettingsCategory({ id: 't-screen', group: 'mine', label: 'help.open', path: '/wide', order: 4, screen: (id) => `/w/${id}/wide-editor` })

describe('settings registry', () => {
  it('lists categories by group and order, and hides the workspace group from a member', () => {
    const member = settingsCategories(ctx).map((item) => item.id)
    expect(member.indexOf('t-first')).toBeLessThan(member.indexOf('t-second'))
    expect(member).not.toContain('t-admin')
    expect(settingsCategories({ ...ctx, isManager: true }).map((item) => item.id)).toContain('t-admin')
  })

  it('replaces a category registered twice and honours its own visibility rule', () => {
    registerSettingsCategory({ id: 't-rule', group: 'mine', label: 'settings.apps', path: '/rule', visible: ({ workspaceId }) => workspaceId === 'only' })
    registerSettingsCategory({ id: 't-rule', group: 'mine', label: 'settings.apps', path: '/rule', visible: ({ workspaceId }) => workspaceId === 'only' })
    expect(settingsCategories({ workspaceId: 'only', isManager: false }).filter((item) => item.id === 't-rule')).toHaveLength(1)
    expect(settingsCategories(ctx).map((item) => item.id)).not.toContain('t-rule')
  })

  it('finds the category of a settings address, and the first one for an unknown path', () => {
    const list = settingsCategories(ctx)
    expect(categoryForPath(list, '/t2')?.id).toBe('t-second')
    expect(categoryForPath(list, '/t2/')?.id).toBe('t-second')
    expect(categoryForPath(list, '/nope')).toBe(list[0])
    expect(parseSettingsPath('/w/abc/settings/admin/members')).toEqual({ workspaceId: 'abc', path: '/admin/members' })
    expect(parseSettingsPath('/w/abc/settings')).toEqual({ workspaceId: 'abc', path: '' })
    expect(parseSettingsPath('/w/abc/projects/p/settings')).toBeNull()
  })

  it('reads the background of a settings address only from a well-formed state', () => {
    expect(settingsBackgroundOf({ settingsBackground: { pathname: '/w/w/docs', search: '', hash: '' } })?.pathname).toBe('/w/w/docs')
    expect(settingsBackgroundOf(null)).toBeUndefined()
    expect(settingsBackgroundOf({ settingsBackground: 3 })).toBeUndefined()
  })
})

let mounts = 0
function Work() {
  const open = useOpenSettings('w')
  const [text, setText] = useState('')
  const seen = useRef(false)
  useEffect(() => { if (!seen.current) { seen.current = true; mounts += 1 } }, [])
  return (
    <div>
      <input aria-label="draft" value={text} onChange={(event) => setText(event.target.value)} />
      <button type="button" onClick={() => open('/t2')}>open settings</button>
    </div>
  )
}
function Where() {
  const location = useLocation()
  return <output aria-label="where">{location.pathname}</output>
}
/** The app's wiring (App.tsx): the screen behind is drawn from its own location while the settings address is current. */
function Harness() {
  const navigate = useNavigate()
  return (
    <>
      <Where />
      <SettingsHost renderModal={(workspaceId) => <SettingsModal workspaceId={workspaceId} />}>
        <Routes>
          <Route path="/w/:workspaceId/docs" element={<Work />} />
          <Route path="/w/:workspaceId" element={<p>workspace home</p>} />
          <Route path="/w/:workspaceId/wide-editor" element={<><p>wide editor</p><button type="button" onClick={() => void navigate(-1)}>done</button></>} />
          <Route path="*" element={<Link to="/w/w/docs">docs</Link>} />
        </Routes>
      </SettingsHost>
    </>
  )
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  mounts = 0
  api.listWorkspaces.mockReset()
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'OWNER' }])
})
afterEach(cleanup)

const where = () => screen.getByLabelText('where').textContent

describe('settings modal', () => {
  it('opens over the screen it came from, keeps that screen mounted, and Esc returns to it with the draft intact', async () => {
    renderWithProviders(<Harness />, { route: '/w/w/docs' })
    fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'half a sentence' } })
    fireEvent.click(screen.getByText('open settings'))
    expect(where()).toBe('/w/w/settings/t2')
    expect(await screen.findByLabelText('second field')).toBeTruthy()
    expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('half a sentence')
    expect(mounts).toBe(1)
    fireEvent(document.querySelector('dialog') as HTMLDialogElement, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(where()).toBe('/w/w/docs'))
    expect(screen.queryByLabelText('second field')).toBeNull()
    expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('half a sentence')
    expect(mounts).toBe(1)
  })

  it('switches category in place and one close still returns to the work', async () => {
    renderWithProviders(<Harness />, { route: '/w/w/docs' })
    fireEvent.click(screen.getByText('open settings'))
    await screen.findByLabelText('second field')
    fireEvent.click(await screen.findByRole('link', { name: 'Quiet for 1 hour' }))
    expect(await screen.findByText('admin page')).toBeTruthy()
    expect(where()).toBe('/w/w/settings/t-admin')
    fireEvent(document.querySelector('dialog') as HTMLDialogElement, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(where()).toBe('/w/w/docs'))
  })

  it('opens the right category for a direct address and uses the workspace home behind it', async () => {
    renderWithProviders(<Harness />, { route: '/w/w/settings/t2' })
    expect(await screen.findByLabelText('second field')).toBeTruthy()
    expect(screen.getByText('workspace home')).toBeTruthy()
    fireEvent(document.querySelector('dialog') as HTMLDialogElement, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(where()).toBe('/w/w'))
  })

  it('opens the first category for an unknown path, and shows workspace categories only to a manager', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role: 'MEMBER' }])
    renderWithProviders(<Harness />, { route: '/w/w/settings/t-admin' })
    expect(await screen.findByText('first page')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Quiet for 1 hour' })).toBeNull()
  })

  it('leaves the modal for the screen of a screen category and comes back to the same category', async () => {
    renderWithProviders(<Harness />, { route: '/w/w/docs' })
    fireEvent.click(screen.getByText('open settings'))
    await screen.findByLabelText('second field')
    fireEvent.click(await screen.findByRole('link', { name: 'About' }))
    expect(await screen.findByText('wide editor')).toBeTruthy()
    expect(where()).toBe('/w/w/wide-editor')
    expect(document.querySelector('dialog')).toBeNull()
    fireEvent.click(screen.getByText('done'))
    expect(await screen.findByLabelText('second field')).toBeTruthy()
    expect(where()).toBe('/w/w/settings/t2')
  })
})
