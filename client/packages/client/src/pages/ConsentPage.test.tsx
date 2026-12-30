import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '@penfii/api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  me: vi.fn(),
  sessions: vi.fn(),
  consentRequest: vi.fn(),
  consentDecision: vi.fn(),
  reauthPassword: vi.fn(),
  reauthProviderStart: vi.fn(),
  identities: vi.fn(),
  listWorkspaces: vi.fn(),
  mcpPolicy: vi.fn(),
}))
vi.mock('../api', () => ({ api }))

import { ReauthStale } from '../modules/identity/ReauthStale'
import { ConsentPage } from './ConsentPage'
import { renderWithProviders } from '../test/renderWithProviders'

const KEY = 'penfii.consent.selection'

const view = {
  id: 'r1',
  clientName: 'Codex',
  clientId: 'https://codex.example/c.json',
  clientKind: 'cimd' as const,
  clientHost: 'codex.example',
  redirectHost: '127.0.0.1',
  loopback: true,
  scopes: [
    { scope: 'workspace:read', highRisk: false, change: false },
    { scope: 'ticket:read', highRisk: false, change: false },
    { scope: 'ticket:write', highRisk: false, change: true },
    { scope: 'doc:write', highRisk: false, change: true },
    { scope: 'doc:delete', highRisk: true, change: true },
  ],
  replacesExisting: false,
  expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
}

const me = { id: 'u1', displayName: 'Alice Kim', email: 'alice@ourspace.dev' }

function sessionsWith(lastReauthAt: string | null) {
  return { items: [{ id: 's1', current: true, authMethod: 'password', deviceLabel: null, createdAt: '2026-11-30T00:00:00Z', lastSeenAt: null, lastReauthAt, expiresAt: '2026-12-01T00:00:00Z' }], reauthMethods: ['password'], reauthWindowSeconds: 600 }
}

let assign: ReturnType<typeof vi.fn>

function mount() {
  return renderWithProviders(<ConsentPage />, { route: '/consent?request=r1' })
}

async function ready() {
  return screen.findByRole('button', { name: 'Allow' })
}

function checkbox(name: RegExp | string) {
  return screen.getByRole('checkbox', { name }) as HTMLInputElement
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.me.mockResolvedValue(me)
  api.listWorkspaces.mockResolvedValue([])
  api.sessions.mockResolvedValue(sessionsWith('2026-11-30T09:00:00Z'))
  api.consentRequest.mockResolvedValue(view)
  api.consentDecision.mockResolvedValue('https://app.example/cb?code=x')
  assign = vi.fn()
  vi.stubGlobal('location', { ...window.location, assign, pathname: '/consent', search: '?request=r1' })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  sessionStorage.clear()
})

describe('consent page', () => {
  it('says which Workspaces keep AI apps out or let them only read, and can still be allowed (PFI-361)', async () => {
    api.listWorkspaces.mockResolvedValue([{ id: 'a', name: 'Sky' }, { id: 'b', name: 'Sea' }, { id: 'c', name: 'Land' }, { id: 'd', name: 'Gone' }])
    api.mcpPolicy.mockImplementation(async (id: string) => {
      if (id === 'd') throw new ApiError(500, 'internal', 'down')
      return { mcpEnabled: id !== 'a', allowWrite: id === 'c' }
    })
    mount()
    expect(await screen.findByText('Sky: AI app (MCP) access is blocked by workspace policy.')).toBeTruthy()
    expect(await screen.findByText('Sea: AI apps can only read, by workspace policy.')).toBeTruthy()
    expect(screen.queryByText(/^(Land|Gone):/)).toBeNull()
    fireEvent.click(await ready())
    await waitFor(() => expect(api.consentDecision).toHaveBeenCalled())
  })

  it('leaves a refused provider confirmation to its notice, which may load after the page is ready', async () => {
    let answer: (value: unknown) => void = () => undefined
    api.identities.mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderWithProviders(<><ReauthStale /><ConsentPage /></>, { route: '/consent?request=r1&auth_error=reauth_stale' })
    // The page has prepared its choice, which is where it drops other reasons from the address.
    await ready()
    await act(async () => { answer({ items: [], hasPassword: true, providers: [] }) })
    expect(await screen.findByText(/or use your password\./)).toBeTruthy()
  })

  it('starts with reading checked, groups the rest and posts exactly what is checked', async () => {
    mount()
    await ready()
    expect(screen.getByText('Codex wants to connect to Penfii')).toBeTruthy()
    expect(screen.getByText(/local address/)).toBeTruthy()
    expect(screen.getByText('Connecting as Alice Kim · alice@ourspace.dev')).toBeTruthy()
    expect(screen.getByText(/To connect another account, end this request/)).toBeTruthy()
    // No way to switch the account on this page.
    expect(screen.queryByRole('button', { name: /sign out|another account/i })).toBeNull()
    expect(checkbox('Viewing').checked).toBe(true)
    expect(checkbox('Creating, editing and settings').checked).toBe(false)
    expect(checkbox(/Delete Docs/).checked).toBe(false)
    expect(screen.getByText('Permissions to allow: 2')).toBeTruthy()
    // The change group says it is more than editing: sharing settings, for the Doc scope that was asked for.
    expect(screen.getByText(/Besides editing, this includes sharing settings/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() => expect(api.consentDecision).toHaveBeenCalledWith('r1', { approve: true, scopes: ['workspace:read', 'ticket:read'] }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://app.example/cb?code=x'))
    expect(screen.getByText('Going back to Codex…')).toBeTruthy()
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('ticks a group as a whole, shows the mixed state and the details, and never adds a high-risk scope', async () => {
    mount()
    await ready()
    const group = checkbox('Creating, editing and settings')
    fireEvent.click(group)
    expect(group.checked).toBe(true)
    expect(checkbox(/Delete Docs/).checked).toBe(false)
    // Both groups now have all their members checked.
    expect(screen.getAllByText('All 2 selected')).toHaveLength(2)
    const details = screen.getAllByRole('button', { name: 'Details (2)' })[1]
    expect(details.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(details)
    expect(details.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(checkbox(/Create and edit Tickets/))
    expect(group.checked).toBe(false)
    expect(group.indeterminate).toBe(true)
    expect(screen.getByText('1 of 2 selected')).toBeTruthy()
    expect(screen.getByText(/Permissions to allow: 3/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() => expect(api.consentDecision).toHaveBeenCalledWith('r1', { approve: true, scopes: ['workspace:read', 'ticket:read', 'doc:write'] }))
  })

  it('cannot allow nothing, and can always deny without any scope', async () => {
    mount()
    await ready()
    fireEvent.click(checkbox('Viewing'))
    const allow = screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement
    expect(allow.disabled).toBe(true)
    expect(screen.getByText('Choose at least one permission to allow')).toBeTruthy()
    api.consentDecision.mockResolvedValue('https://app.example/cb?error=access_denied')
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(api.consentDecision).toHaveBeenCalledWith('r1', { approve: false, scopes: [] }))
    expect(await screen.findByText('You denied the connection')).toBeTruthy()
  })

  it('says what a write includes even when the read was not requested, without counting it', async () => {
    api.consentRequest.mockResolvedValue({ ...view, loopback: false, scopes: [{ scope: 'ticket:write', highRisk: false, change: true }] })
    mount()
    await ready()
    expect(screen.queryByRole('checkbox', { name: 'Viewing' })).toBeNull()
    fireEvent.click(checkbox('Creating, editing and settings'))
    expect(screen.getByText('Permissions to allow: 1')).toBeTruthy()
    expect(screen.getByText(/writing Tickets includes viewing Tickets/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Details (1)' }))
    expect(screen.getByText('Includes viewing Tickets')).toBeTruthy()
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  })

  it('marks an unchecked read as included with the checked write', async () => {
    mount()
    await ready()
    fireEvent.click(screen.getAllByRole('button', { name: 'Details (2)' })[0])
    fireEvent.click(checkbox(/Read Tickets and comments/))
    expect(screen.queryByText('Included with writing Tickets')).toBeNull()
    fireEvent.click(checkbox('Creating, editing and settings'))
    expect(screen.getByText('Included with writing Tickets')).toBeTruthy()
  })

  it('shows the replacement warning before the decision', async () => {
    api.consentRequest.mockResolvedValue({ ...view, replacesExisting: true })
    mount()
    await ready()
    expect(screen.getByText(/already connected\. Allowing replaces that connection.*Denying keeps it/)).toBeTruthy()
  })

  it('sends once, however often Allow is pressed', async () => {
    let finish!: (value: string) => void
    api.consentDecision.mockReturnValue(new Promise<string>((resolve) => (finish = resolve)))
    mount()
    const allow = await ready()
    fireEvent.click(allow)
    fireEvent.click(allow)
    expect(api.consentDecision).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Allowing…')).toBeTruthy()
    expect(checkbox('Viewing').disabled).toBe(true)
    // Kept while it is on the wire: an ended session sends the person to sign in and back to this choice.
    expect(JSON.parse(sessionStorage.getItem(KEY) ?? '{}')).toMatchObject({ requestId: 'r1', userId: 'u1', scopes: ['workspace:read', 'ticket:read'], reason: 'submit' })
    await act(async () => finish('https://app.example/cb?code=x'))
    expect(assign).toHaveBeenCalledTimes(1)
  })

  it('confirms the password once and sends the same choice again, without another Allow', async () => {
    api.consentDecision
      .mockRejectedValueOnce(new ApiError(403, 'reauth_required', 'recent authentication is required', { methods: ['password'] }))
      .mockResolvedValueOnce('https://app.example/cb?code=y')
    api.reauthPassword.mockResolvedValue(undefined)
    mount()
    await ready()
    fireEvent.click(checkbox(/Delete Docs/))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/To allow high-risk permissions \(Delete Docs\)/)).toBeTruthy()
    expect(within(dialog).getByText(/2 viewing · 0 changing · 1 high-risk/)).toBeTruthy()
    // The choice is frozen while the confirmation is open.
    expect(checkbox('Viewing').disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: '1234' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://app.example/cb?code=y'))
    expect(api.consentDecision).toHaveBeenCalledTimes(2)
    for (const call of api.consentDecision.mock.calls) expect(call).toEqual(['r1', { approve: true, scopes: ['workspace:read', 'ticket:read', 'doc:delete'] }])
  })

  it('closing the confirmation sends nothing and keeps the choice', async () => {
    api.consentDecision.mockRejectedValueOnce(new ApiError(403, 'reauth_required', 'x', { methods: ['password'] }))
    mount()
    await ready()
    fireEvent.click(checkbox(/Delete Docs/))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(false))
    expect(api.consentDecision).toHaveBeenCalledTimes(1)
    expect(checkbox(/Delete Docs/).checked).toBe(true)
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('keeps the frozen choice before leaving for a provider, and sends nothing itself', async () => {
    api.consentDecision.mockRejectedValueOnce(new ApiError(403, 'reauth_required', 'x', { methods: ['provider:google'] }))
    api.reauthProviderStart.mockResolvedValue('https://accounts.example/auth')
    mount()
    await ready()
    fireEvent.click(checkbox(/Delete Docs/))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/kept in this tab for a short time/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /google/i }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://accounts.example/auth'))
    expect(api.reauthProviderStart).toHaveBeenCalledWith('google', '/consent?request=r1')
    expect(JSON.parse(sessionStorage.getItem(KEY) ?? '{}')).toMatchObject({
      requestId: 'r1',
      userId: 'u1',
      clientId: view.clientId,
      scopes: ['workspace:read', 'ticket:read', 'doc:delete'],
      reason: 'provider',
      reauthBefore: '2026-11-30T09:00:00Z',
      reauthKnown: true,
    })
    expect(api.consentDecision).toHaveBeenCalledTimes(1)
  })

  it('back from the provider with a newer proof: the choice is shown again, and only the person sends it', async () => {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ requestId: 'r1', userId: 'u1', clientId: view.clientId, scopes: ['workspace:read', 'doc:delete', 'member:write'], savedAt: Date.now() - 30_000, reason: 'provider', reauthBefore: '2026-11-30T09:00:00Z', reauthKnown: true }),
    )
    api.sessions.mockResolvedValue(sessionsWith(new Date().toISOString()))
    mount()
    const allow = await ready()
    expect(screen.getByText('You confirmed it is you')).toBeTruthy()
    expect(checkbox(/Delete Docs/).checked).toBe(true)
    // `ticket:read` was not part of the kept choice; `member:write` was never requested and is not added.
    expect(checkbox('Viewing').indeterminate).toBe(true)
    expect(api.consentDecision).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(allow))
    fireEvent.click(allow)
    await waitFor(() => expect(api.consentDecision).toHaveBeenCalledWith('r1', { approve: true, scopes: ['workspace:read', 'doc:delete'] }))
  })

  it('back from a provider that did not confirm the person: the kept choice is dropped and the page says so', async () => {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ requestId: 'r1', userId: 'u1', clientId: view.clientId, scopes: ['doc:delete'], savedAt: Date.now() - 30_000, reason: 'provider', reauthBefore: '2026-11-30T09:00:00Z', reauthKnown: true }),
    )
    mount()
    await ready()
    expect(screen.getByText(/did not finish, so your choice went back to the start/)).toBeTruthy()
    expect(checkbox(/Delete Docs/).checked).toBe(false)
    expect(checkbox('Viewing').checked).toBe(true)
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('a choice kept by someone else, or for another app, is not shown', async () => {
    for (const other of [{ userId: 'u2' }, { clientId: 'https://other.example/c.json' }]) {
      sessionStorage.setItem(
        KEY,
        JSON.stringify({ requestId: 'r1', userId: 'u1', clientId: view.clientId, scopes: ['doc:delete'], savedAt: Date.now(), reason: 'submit', reauthBefore: null, reauthKnown: true, ...other }),
      )
      api.sessions.mockResolvedValue(sessionsWith(new Date(Date.now() + 1000).toISOString()))
      mount()
      await ready()
      expect(checkbox(/Delete Docs/).checked).toBe(false)
      expect(screen.queryByText('You signed in again')).toBeNull()
      cleanup()
    }
  })

  it('signed in again after the session ended: the choice is back with its own notice', async () => {
    sessionStorage.setItem(
      KEY,
      JSON.stringify({ requestId: 'r1', userId: 'u1', clientId: view.clientId, scopes: ['workspace:read', 'ticket:write'], savedAt: Date.now() - 60_000, reason: 'submit', reauthBefore: '2026-11-30T09:00:00Z', reauthKnown: true }),
    )
    api.sessions.mockResolvedValue(sessionsWith(new Date().toISOString()))
    mount()
    await ready()
    expect(screen.getByText('You signed in again')).toBeTruthy()
    expect(checkbox('Creating, editing and settings').indeterminate).toBe(true)
  })

  it('after a send with no answer, keeps the choice and offers to allow again when the request is still open', async () => {
    api.consentDecision.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce('https://app.example/cb?code=z')
    mount()
    await ready()
    fireEvent.click(checkbox('Creating, editing and settings'))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByText(/This request is still undecided/)).toBeTruthy()
    expect(api.consentRequest).toHaveBeenCalledTimes(2)
    expect(checkbox('Creating, editing and settings').checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Allow again' }))
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://app.example/cb?code=z'))
    expect(api.consentDecision.mock.calls[0]).toEqual(api.consentDecision.mock.calls[1])
  })

  it('after a lost answer and a request that is gone, says the result is unknown and guesses nothing', async () => {
    api.consentDecision.mockRejectedValueOnce(new ApiError(503, 'db_unavailable', 'down'))
    mount()
    await ready()
    api.consentRequest.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(await screen.findByText('The result of the connection is unknown')).toBeTruthy()
    expect(screen.queryByText(/can no longer be used/)).toBeNull()
    expect(screen.queryByText(/Going back/)).toBeNull()
    expect(api.consentDecision).toHaveBeenCalledTimes(1)
    expect(assign).not.toHaveBeenCalled()
    expect(sessionStorage.getItem(KEY)).toBeNull()
  })

  it('a request that cannot be used any more, however it ended, is one screen', async () => {
    api.consentRequest.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    mount()
    expect(await screen.findByText('This connection request can no longer be used')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Close window' })).toBeTruthy()
    cleanup()
    api.consentRequest.mockResolvedValue(view)
    api.consentDecision.mockRejectedValue(new ApiError(404, 'not_found', 'not found'))
    mount()
    fireEvent.click(await ready())
    expect(await screen.findByText('This connection request can no longer be used')).toBeTruthy()
  })

  it('a request that could not be loaded is not "signed out" and can be tried again', async () => {
    api.consentRequest.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await ready()).toBeTruthy()
  })

  it('says where the app name comes from, and that a self-registered app is unverified', async () => {
    mount()
    expect(await screen.findByText(/information published at codex\.example/)).toBeTruthy()
    cleanup()
    api.consentRequest.mockResolvedValue({ ...view, clientKind: 'dcr', clientHost: null })
    mount()
    expect(await screen.findByText(/registered itself, and nothing confirms its name/)).toBeTruthy()
  })
})
