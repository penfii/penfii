import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { ConnectedApps } from './ConnectedApps'

const URL = 'https://penfii.example/mcp'
type Info = Awaited<ReturnType<typeof api.serverInfo>>
type Grants = Awaited<ReturnType<typeof api.oauthGrants>>
const info = (features: string[]): Info => ({
  apiVersion: 'penfii.chat.v1',
  features,
  limits: { messageBodyMaxBytes: null, fileMaxBytes: null, sessionTtlSeconds: null },
  ...(features.includes('mcp') ? { mcpUrl: URL } : {}),
})
const grant = (id: string, scopes: string[]) => ({ id, clientName: id, scopes, lastUsedAt: null }) as unknown as Grants[number]

function mount() {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  render(
    <QueryClientProvider client={new QueryClient()}><I18nProvider><ConnectedApps /></I18nProvider></QueryClientProvider>,
  )
}

describe('connected apps', () => {
  beforeEach(() => { vi.spyOn(api, 'listWorkspaces').mockResolvedValue([]) })
  afterEach(() => { vi.restoreAllMocks() })

  it('shows the address of the chosen tools and says the permissions in words', async () => {
    vi.spyOn(api, 'serverInfo').mockResolvedValue(info(['mcp']))
    vi.spyOn(api, 'oauthGrants').mockResolvedValue([grant('Codex', ['doc:delete', 'ticket:read', 'ticket:write', 'later:new'])])
    mount()
    const address = await screen.findByRole('textbox', { name: 'MCP server URL' })
    expect(address).toHaveProperty('value', URL)
    fireEvent.click(screen.getByRole('radio', { name: /Core tools only/ }))
    expect(address).toHaveProperty('value', `${URL}?toolsets=core`)
    fireEvent.click(screen.getByRole('radio', { name: /All tools/ }))
    expect(address).toHaveProperty('value', URL)

    expect(await screen.findByText('See Tickets, later:new')).toBeTruthy()
    expect(screen.getByText('Creating and editing Tickets')).toBeTruthy()
    expect(screen.getByText('Delete Docs')).toBeTruthy()
    expect(screen.queryByText(/doc:delete|ticket:write/)).toBeNull()
    const details = screen.getByRole('button', { name: 'Details (4)' })
    fireEvent.click(details)
    expect(screen.getByText('Create and edit Tickets, write comments')).toBeTruthy()
    expect(details.getAttribute('aria-expanded')).toBe('true')
    expect(details.textContent).toBe('Hide details')
  })

  it('says that the server has no MCP, with no address', async () => {
    vi.spyOn(api, 'serverInfo').mockResolvedValue(info([]))
    const grants = vi.spyOn(api, 'oauthGrants')
    mount()
    expect(await screen.findByText('This server does not offer MCP, so no app can be connected.')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(grants).not.toHaveBeenCalled()
  })

  it('keeps the address when there is no app, and when the list cannot be read', async () => {
    vi.spyOn(api, 'serverInfo').mockResolvedValue(info(['mcp']))
    const grants = vi.spyOn(api, 'oauthGrants').mockResolvedValue([])
    mount()
    expect(await screen.findByText('No apps are connected')).toBeTruthy()
    expect(screen.getByRole('textbox')).toBeTruthy()
    document.body.innerHTML = ''
    grants.mockRejectedValue(new Error('down'))
    mount()
    await waitFor(() => expect(screen.getByRole('button', { name: /again|retry/i })).toBeTruthy(), { timeout: 5000 })
    expect(screen.queryByText('No apps are connected')).toBeNull()
    expect(screen.getByRole('textbox')).toBeTruthy()
  })

  it('says where Workspace policy blocks AI apps or lets them only read, and nothing for the others (PFI-361)', async () => {
    vi.spyOn(api, 'serverInfo').mockResolvedValue(info(['mcp']))
    vi.spyOn(api, 'oauthGrants').mockResolvedValue([grant('Codex', ['ticket:read'])])
    const revoke = vi.spyOn(api, 'revokeOAuthGrant').mockResolvedValue(undefined)
    vi.spyOn(api, 'listWorkspaces').mockResolvedValue(['Off', 'Look', 'Open', 'Unread'].map((name) => ({ id: name, name })) as Awaited<ReturnType<typeof api.listWorkspaces>>)
    const flags: Record<string, [boolean, boolean]> = { Off: [false, false], Look: [true, false], Open: [true, true] }
    vi.spyOn(api, 'mcpPolicy').mockImplementation(async (id) => {
      const [mcpEnabled, allowWrite] = flags[id] ?? []
      if (mcpEnabled === undefined) throw new Error('down')
      return { mcpEnabled, allowWrite } as Awaited<ReturnType<typeof api.mcpPolicy>>
    })
    mount()
    expect(await screen.findByText('Off: AI app (MCP) access is blocked by workspace policy.')).toBeTruthy()
    expect(await screen.findByText('Look: AI apps can only read, by workspace policy.')).toBeTruthy()
    expect(screen.queryByText(/^(Open|Unread):/)).toBeNull()
    // A policy that cannot be read takes nothing away.
    // One app is asked about too: it cannot be undone.
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(revoke).not.toHaveBeenCalled()
    const dialog = screen.getByRole('dialog', { name: 'Disconnect Codex?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('Codex'))
  })

  // UI-2 R-12: one press ended every app's access, with no question.
  it('asks before it disconnects every app, naming them', async () => {
    vi.spyOn(api, 'serverInfo').mockResolvedValue(info(['mcp']))
    vi.spyOn(api, 'oauthGrants').mockResolvedValue([grant('Codex', ['ticket:read']), grant('Claude', ['ticket:read'])])
    const revoke = vi.spyOn(api, 'revokeAllOAuthGrants').mockResolvedValue(undefined)
    mount()
    const all = await screen.findByRole('button', { name: 'Disconnect all apps' })
    fireEvent.click(all)
    const dialog = screen.getByRole('dialog', { name: 'Disconnect all apps?' })
    expect(dialog.textContent).toContain('Codex, Claude')
    expect(dialog.textContent).toContain('allow each one again')
    fireEvent.click(within(dialog).getByRole('button', { name: /back/i }))
    expect(revoke).not.toHaveBeenCalled()
    fireEvent.click(all)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect all apps' }))
    await waitFor(() => expect(revoke).toHaveBeenCalledTimes(1))
  })
})
