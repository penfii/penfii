import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({ getSpacePurgeImpact: vi.fn(), purgeSpace: vi.fn(), reauthPassword: vi.fn() }))
vi.mock('../../api', () => ({ api }))

import { SpacePurgeDialog, typedNameMatches } from './SpacePurgeDialog'
import { renderWithProviders } from '../../test/renderWithProviders'

const project = { kind: 'PROJECT', id: 'p1', name: 'Apollo', ticketPrefix: 'APO', visibility: null, projectId: null, projectName: null, trashedAt: '2026-12-03T09:00:00Z', trashedBy: 'u1', trashedByName: 'Ada', restoresTo: 'ACTIVE' } as const
const channel = { ...project, kind: 'CHANNEL', id: 'c1', name: 'ops', ticketPrefix: null, visibility: 'PUBLIC' } as const
const impact = (over: object = {}) => ({
  kind: 'PROJECT', id: 'p1', name: 'Apollo', ticketPrefix: 'APO', trashedAt: '2026-12-03T09:00:00Z', canPurge: true, refusal: null,
  counts: { channels: 2, tickets: 14, docs: 3, messages: 40, files: 0 }, restricted: [], reauthWindowSeconds: 600, recentlyAuthenticated: true, ...over,
})
const result = { kind: 'PROJECT', id: 'p1', name: 'Apollo', ticketPrefix: 'APO', counts: impact().counts, purgedAt: '2026-12-18T09:00:00Z' }

function mount(item: typeof project | typeof channel = project) {
  const handlers = { onClose: vi.fn(), onStart: vi.fn(), onDone: vi.fn() }
  renderWithProviders(<SpacePurgeDialog item={item} {...handlers} />)
  return handlers
}
const confirm = () => screen.getByRole('button', { name: 'Delete permanently' }) as HTMLButtonElement
const nameField = () => screen.getByRole('textbox', { name: /Type the name to confirm/ })

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  api.getSpacePurgeImpact.mockResolvedValue(impact())
  api.purgeSpace.mockResolvedValue(result)
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('The name that confirms a deletion', () => {
  it('is the exact name, trimmed; a channel may be typed with its #', () => {
    expect(typedNameMatches(' Apollo ', 'Apollo', false)).toBe(true)
    expect(typedNameMatches('apollo', 'Apollo', false)).toBe(false)
    expect(typedNameMatches('#Apollo', 'Apollo', false)).toBe(false)
    expect(typedNameMatches('#ops', 'ops', true)).toBe(true)
    expect(typedNameMatches('ops', 'ops', true)).toBe(true)
    expect(typedNameMatches('', '', true)).toBe(false)
    expect(typedNameMatches('#', '', true)).toBe(false)
  })
})

describe('Deleting a Project or channel for good (PFI-170)', () => {
  it('says what goes and what stays, retires the prefix, and keeps the red button off until the name is typed', async () => {
    mount()
    expect(await screen.findByText('14 Ticket(s)')).toBeTruthy()
    expect(screen.getByText('2 channel(s)')).toBeTruthy()
    expect(screen.getByText('40 message(s)')).toBeTruthy()
    expect(screen.queryByText(/attached file/)).toBeNull()
    expect(screen.getByText('Tickets that were moved to other Projects')).toBeTruthy()
    expect(screen.getByText(/The Ticket prefix APO cannot be used again/)).toBeTruthy()
    expect(screen.getByText(/This cannot be undone/)).toBeTruthy()
    expect(screen.getByText('Your identity is confirmed.')).toBeTruthy()
    expect(confirm().disabled).toBe(true)
    fireEvent.change(nameField(), { target: { value: 'Apoll' } })
    expect(confirm().disabled).toBe(true)
    fireEvent.change(nameField(), { target: { value: 'Apollo' } })
    expect(confirm().disabled).toBe(false)
  })

  it('names what the person cannot read by kind, without a count', async () => {
    api.getSpacePurgeImpact.mockResolvedValue(impact({ counts: { channels: 0, tickets: 0, docs: 0, messages: 0, files: 0 }, restricted: ['CHANNEL', 'TICKET'] }))
    mount()
    expect(await screen.findByText('Also deleted: channels, Tickets you cannot read. They are not counted here.')).toBeTruthy()
    expect(screen.queryByText('Nothing you can read is deleted with it.')).toBeNull()
  })

  it('shows why a person who holds only one of the two roles cannot delete, and sends nothing', async () => {
    api.getSpacePurgeImpact.mockResolvedValue(impact({ canPurge: false, refusal: 'workspace_admin_required' }))
    mount()
    expect(await screen.findByText(/Only someone who is a Workspace owner or admin/)).toBeTruthy()
    expect(nameField()).toHaveProperty('disabled', true)
    expect(confirm().disabled).toBe(true)
    expect(api.purgeSpace).not.toHaveBeenCalled()
  })

  it('sends the typed name with the time it was opened for, and reports the deletion', async () => {
    const handlers = mount()
    await screen.findByText('14 Ticket(s)')
    fireEvent.change(nameField(), { target: { value: 'Apollo' } })
    fireEvent.click(confirm())
    await waitFor(() => expect(handlers.onDone).toHaveBeenCalledWith(true))
    expect(handlers.onStart).toHaveBeenCalledTimes(1)
    expect(api.purgeSpace).toHaveBeenCalledTimes(1)
    const [kind, id, body, key] = api.purgeSpace.mock.calls[0] as [string, string, { confirmName: string; expectedTrashedAt: string }, string]
    expect([kind, id, body]).toEqual(['PROJECT', 'p1', { confirmName: 'Apollo', expectedTrashedAt: '2026-12-03T09:00:00Z' }])
    expect(key.length).toBeGreaterThan(8)
  })

  it('takes a channel typed with its #', async () => {
    api.getSpacePurgeImpact.mockResolvedValue(impact({ kind: 'CHANNEL', id: 'c1', name: 'ops', ticketPrefix: null, counts: { channels: 1, tickets: 0, docs: 0, messages: 5, files: 0 } }))
    mount(channel)
    await screen.findByText('5 message(s)')
    expect(screen.queryByText(/Ticket prefix/)).toBeNull()
    fireEvent.change(nameField(), { target: { value: '#ops' } })
    expect(confirm().disabled).toBe(false)
  })

  it('asks for the sign-in when the server says it is stale, keeps the name, and sends the same request again', async () => {
    api.purgeSpace.mockRejectedValueOnce(new ApiError(403, 'reauth_required', 'x', { methods: ['password'] })).mockResolvedValueOnce(result)
    api.reauthPassword.mockResolvedValue(undefined)
    const handlers = mount()
    await screen.findByText('14 Ticket(s)')
    fireEvent.change(nameField(), { target: { value: 'Apollo' } })
    fireEvent.click(confirm())
    const password = await screen.findByLabelText(/password/i)
    fireEvent.change(password, { target: { value: 'secret-pass' } })
    fireEvent.submit(password.closest('form') as HTMLFormElement)
    await waitFor(() => expect(handlers.onDone).toHaveBeenCalledWith(true))
    expect(api.reauthPassword).toHaveBeenCalledWith('secret-pass')
    expect(api.purgeSpace).toHaveBeenCalledTimes(2)
    expect(api.purgeSpace.mock.calls[1]?.[2]).toEqual(api.purgeSpace.mock.calls[0]?.[2])
    expect(api.purgeSpace.mock.calls[1]?.[3]).toBe(api.purgeSpace.mock.calls[0]?.[3])
  })

  it.each([
    [new ApiError(409, 'state_changed', 'x'), /It changed after you opened this/],
    [new ApiError(404, 'not_found', 'x'), /already restored or deleted/],
    [new ApiError(409, 'project_not_trashed', 'x'), /already restored or deleted/],
    [new ApiError(403, 'workspace_admin_required', 'x'), /permissions changed/],
    [new ApiError(409, 'confirm_name_mismatch', 'x'), /name does not match/],
  ])('says in plain words that nothing was deleted when it is refused (%#)', async (refusal, text) => {
    api.purgeSpace.mockRejectedValue(refusal)
    const handlers = mount()
    await screen.findByText('14 Ticket(s)')
    fireEvent.change(nameField(), { target: { value: 'Apollo' } })
    fireEvent.click(confirm())
    expect(await screen.findByText(text)).toBeTruthy()
    expect(handlers.onDone).toHaveBeenCalledWith(false)
    // The dialog stays, with the name typed, so the person can read it and try again or cancel.
    expect((nameField() as HTMLInputElement).value).toBe('Apollo')
  })

  it('keeps the same key for a retry after an answer that never came, and a new one after a refusal', async () => {
    api.purgeSpace.mockRejectedValueOnce(new ApiError(0, 'network', 'x')).mockRejectedValueOnce(new ApiError(409, 'state_changed', 'x')).mockResolvedValue(result)
    mount()
    await screen.findByText('14 Ticket(s)')
    fireEvent.change(nameField(), { target: { value: 'Apollo' } })
    fireEvent.click(confirm())
    await screen.findByText(/No answer came back/)
    fireEvent.click(confirm())
    await screen.findByText(/It changed after you opened this/)
    fireEvent.click(confirm())
    await waitFor(() => expect(api.purgeSpace).toHaveBeenCalledTimes(3))
    const keys = api.purgeSpace.mock.calls.map((call) => call[3])
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[1])
  })

  it('says so when it cannot tell what would go, and does not offer to delete', async () => {
    api.getSpacePurgeImpact.mockRejectedValue(new ApiError(503, 'unavailable', 'x'))
    mount()
    expect(await screen.findByText(/Could not check what would be deleted/)).toBeTruthy()
    expect(confirm().disabled).toBe(true)
  })
})
