import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { StorageCard } from './StorageCard'

const api = vi.hoisted(() => ({ workspaceStorage: vi.fn() }))
vi.mock('../../api', () => ({ api }))

const mount = () => {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  render(<QueryClientProvider client={new QueryClient()}><I18nProvider><StorageCard workspaceId="w" /></I18nProvider></QueryClientProvider>)
}

describe('the storage card (PFI-266)', () => {
  beforeEach(() => { api.workspaceStorage.mockReset() })

  it('shows the total, each use and the limits, with "Off" for one that is not set', async () => {
    api.workspaceStorage.mockResolvedValue({
      measuredAt: '2026-12-24T08:00:00Z',
      files: { totalCount: 3, totalBytes: 3 * 1024 ** 3, byUse: [{ use: 'DOC', count: 3, bytes: 3 * 1024 ** 3 }, { use: 'TICKET', count: 0, bytes: 0 }] },
      limits: { fileMaxBytes: 25 * 1024 ** 2, messageFileMaxCount: 10, messageFileMaxBytes: null, ticketTrashDays: null, spaceCleanupDays: 30 },
    })
    mount()
    await screen.findByText('Docs')
    const text = document.body.textContent ?? ''
    // A decimal only from GB up, the message limits on one line.
    for (const part of ['Docs', 'Tickets0 B · 0 files', '3.0 GB 3 files', '3.0 GB · 3 files', 'Largest file25 MB', 'Attachments of one message10 files', 'Ticket trash is emptiedOff', 'cleanedafter 30 days', 'The server operator sets']) expect(text).toContain(part)
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull()
  })

  it('shows 0 B and a sentence, not rows of zeros, for a Workspace without files', async () => {
    api.workspaceStorage.mockResolvedValue({
      measuredAt: '2026-12-24T08:00:00Z',
      files: { totalCount: 0, totalBytes: 0, byUse: [{ use: 'DOC', count: 0, bytes: 0 }] },
      limits: { fileMaxBytes: null, messageFileMaxCount: null, messageFileMaxBytes: null, ticketTrashDays: null, spaceCleanupDays: null },
    })
    mount()
    await screen.findByText('No file has been uploaded yet.')
    expect(screen.getByText('0 B')).toBeTruthy()
    expect(screen.queryByText('Docs')).toBeNull()
  })

  it('says when it cannot be read and reads again when asked', async () => {
    api.workspaceStorage.mockRejectedValue(new Error('offline'))
    mount()
    fireEvent.click(await screen.findByRole('button', { name: /retry|try again/i }))
    expect(api.workspaceStorage).toHaveBeenCalledTimes(2)
  })
})
