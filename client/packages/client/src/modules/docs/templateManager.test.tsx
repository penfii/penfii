import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@penfii/api-client'

const api = vi.hoisted(() => ({
  getDocTree: vi.fn(), getDocTemplates: vi.fn(), getDocHome: vi.fn(), getDocRecent: vi.fn(), getDocActivity: vi.fn(),
  getFavorites: vi.fn(), getDocProjectConflicts: vi.fn(), getDocTemplate: vi.fn(), updateDocTemplate: vi.fn(), deleteDocTemplate: vi.fn(),
  me: vi.fn(), getSpace: vi.fn(), listWorkspaces: vi.fn(), serverInfo: vi.fn(),
}))
vi.mock('../../api', () => ({ api }))

import { DocsScreen } from './DocsScreen'
import { renderWithProviders } from '../../test/renderWithProviders'

const mine = { id: 't1', name: 'Weekly', createdBy: 'u1', version: 3 }
const theirs = { id: 't2', name: 'Retro', createdBy: 'u2', version: 1 }

function asRole(role: string) {
  api.listWorkspaces.mockResolvedValue([{ id: 'w', name: 'W', role }])
}

beforeEach(() => {
  localStorage.setItem('penfii.locale', 'en-US')
  Object.values(api).forEach((fn) => fn.mockReset())
  api.me.mockResolvedValue({ id: 'u1', email: 'a@x', displayName: 'Kim' })
  api.getDocTree.mockResolvedValue([])
  api.getDocTemplates.mockResolvedValue([mine, theirs])
  api.getFavorites.mockResolvedValue([])
  api.getSpace.mockResolvedValue({ projects: [], teams: [], channels: [], dms: [] })
  api.getDocProjectConflicts.mockResolvedValue([])
  api.getDocHome.mockResolvedValue({ projects: [], unassigned: null })
  api.getDocRecent.mockResolvedValue({ items: [], nextCursor: null })
  api.getDocActivity.mockResolvedValue({ items: [], nextCursor: null })
  api.serverInfo.mockResolvedValue({ limits: { fileMaxBytes: 1000 } })
  api.getDocTemplate.mockImplementation((_ws: string, id: string) => Promise.resolve(id === 't1' ? { ...mine, contentMd: '# Agenda' } : { ...theirs, contentMd: 'Went well' }))
  asRole('MEMBER')
})
afterEach(cleanup)

const mount = () => renderWithProviders(<DocsScreen withTree />, { route: '/w/w/docs', path: '/w/:workspaceId/docs' })

async function openManager() {
  mount()
  fireEvent.click(await screen.findByRole('button', { name: 'Manage templates' }))
  return screen.findByRole('dialog', { name: 'Templates' })
}

describe('Managing templates (M33)', () => {
  it('lets a member change only the templates they made; an admin changes every one', async () => {
    let dialog = await openManager()
    await within(dialog).findByText('Retro')
    expect(within(dialog).getByRole('button', { name: 'Edit “Weekly”' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Delete “Weekly”' })).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Edit “Retro”' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Delete “Retro”' })).toBeNull()
    expect(within(dialog).getAllByRole('button', { name: 'Start from this' })).toHaveLength(2)
    cleanup()

    asRole('ADMIN')
    dialog = await openManager()
    expect(await within(dialog).findByRole('button', { name: 'Edit “Retro”' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Delete “Retro”' })).toBeTruthy()
  })

  it('saves a new name and text from the version that was opened', async () => {
    api.updateDocTemplate.mockResolvedValue({ ...mine, name: 'Weekly sync', contentMd: '# Agenda\n- item', version: 4 })
    const dialog = await openManager()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' }))
    const name = await screen.findByLabelText('Template name') as HTMLInputElement
    await waitFor(() => expect(name.value).toBe('Weekly'))
    fireEvent.change(name, { target: { value: 'Weekly sync' } })
    const text = await screen.findByLabelText('Template content') as HTMLTextAreaElement
    expect(text.value).toBe('# Agenda')
    fireEvent.change(text, { target: { value: '# Agenda\n- item' } })
    const templatesBefore = api.getDocTemplates.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.updateDocTemplate).toHaveBeenCalledWith('w', 't1', { name: 'Weekly sync', contentMd: '# Agenda\n- item', expectedVersion: 3 }))
    expect(await screen.findByText('Template saved.')).toBeTruthy()
    await waitFor(() => expect(api.getDocTemplates.mock.calls.length).toBeGreaterThan(templatesBefore))
  })

  it('keeps the text on a conflict and loads the latest only when asked', async () => {
    api.updateDocTemplate.mockRejectedValue(new ApiError(409, 'version_conflict', 'changed'))
    const dialog = await openManager()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' }))
    const text = await screen.findByLabelText('Template content') as HTMLTextAreaElement
    await waitFor(() => expect(text.value).toBe('# Agenda'))
    fireEvent.change(text, { target: { value: 'Mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await screen.findByText(/Someone changed this template in the meantime/)).toBeTruthy()
    expect((screen.getByLabelText('Template content') as HTMLTextAreaElement).value).toBe('Mine')
    api.getDocTemplate.mockResolvedValue({ ...mine, version: 4, contentMd: 'Theirs' })
    fireEvent.click(screen.getByRole('button', { name: 'Load the latest (discard my changes)' }))
    await waitFor(() => expect((screen.getByLabelText('Template content') as HTMLTextAreaElement).value).toBe('Theirs'))
    api.updateDocTemplate.mockResolvedValue({ ...mine, version: 5, contentMd: 'Theirs!' })
    fireEvent.change(screen.getByLabelText('Template content'), { target: { value: 'Theirs!' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.updateDocTemplate).toHaveBeenLastCalledWith('w', 't1', { contentMd: 'Theirs!', expectedVersion: 4 }))
  })

  it('says so when the template is no longer theirs to change, and keeps the text', async () => {
    api.updateDocTemplate.mockRejectedValue(new ApiError(403, 'forbidden', 'no'))
    const dialog = await openManager()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' }))
    const name = await screen.findByLabelText('Template name') as HTMLInputElement
    await waitFor(() => expect(name.value).toBe('Weekly'))
    fireEvent.change(name, { target: { value: 'Other' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    expect(await screen.findByText(/Only the person who made this template and workspace admins can change it/)).toBeTruthy()
    expect((screen.getByLabelText('Template name') as HTMLInputElement).value).toBe('Other')
    expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('asks before leaving unsaved changes: keep editing or discard', async () => {
    const dialog = await openManager()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' }))
    const name = await screen.findByLabelText('Template name') as HTMLInputElement
    await waitFor(() => expect(name.value).toBe('Weekly'))
    fireEvent.change(name, { target: { value: 'Changed' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))
    expect((screen.getByLabelText('Template name') as HTMLInputElement).value).toBe('Changed')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    expect(await screen.findByRole('button', { name: 'Edit “Weekly”' })).toBeTruthy()
    expect(api.updateDocTemplate).not.toHaveBeenCalled()
  })

  it('Escape asks before dropping changes and leaves the dialog open; without changes it goes back to the list (CC-28)', async () => {
    const dialog = await openManager()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' }))
    const body = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Template content' })
    await waitFor(() => expect(body.value).toBe('# Agenda'))
    fireEvent.change(body, { target: { value: '# Agenda\n\nmore' } })
    fireEvent.keyDown(body, { key: 'Escape' })
    expect(await screen.findByRole('group', { name: 'Unsaved changes' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))
    // The dialog's own Escape (the name field, the close button) asks too.
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(await screen.findByRole('group', { name: 'Unsaved changes' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Template content' }).value).toBe('# Agenda\n\nmore')
    expect(screen.getByRole('dialog', { name: 'Edit template: Weekly' })).toBeTruthy()
    // Discarded: back to the list, still in the dialog; Escape there with nothing changed closes only the editor.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' }))
    const again = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Template content' })
    await waitFor(() => expect(again.value).toBe('# Agenda'))
    fireEvent.keyDown(again, { key: 'Escape' })
    expect(await within(dialog).findByRole('button', { name: 'Edit “Weekly”' })).toBeTruthy()
    expect(api.updateDocTemplate).not.toHaveBeenCalled()
  })

  it('deletes after asking, and reports a refusal', async () => {
    api.deleteDocTemplate.mockResolvedValueOnce(undefined)
    const dialog = await openManager()
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete “Weekly”' }))
    const confirm = await screen.findByRole('dialog', { name: 'Delete template' })
    expect(within(confirm).getByText(/Documents already made from it stay as they are/)).toBeTruthy()
    expect(api.deleteDocTemplate).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deleteDocTemplate).toHaveBeenCalledWith('w', 't1'))
    expect(await screen.findByText('Deleted the template “Weekly”.')).toBeTruthy()

    api.deleteDocTemplate.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'no'))
    fireEvent.click(screen.getByRole('button', { name: 'Delete “Weekly”' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete template' })).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText(/Only the person who made this template/)).toBeTruthy()
  })
})
