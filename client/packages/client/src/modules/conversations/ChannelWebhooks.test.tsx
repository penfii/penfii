import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { AuthorCard } from '../people/AuthorCard'
import { ChannelWebhooksButton } from './ChannelWebhooks'

vi.mock('../../api', () => ({
  api: {
    listChannelWebhooks: vi.fn(),
    createChannelWebhook: vi.fn(),
    rotateWebhook: vi.fn(),
    revokeWebhook: vi.fn(),
    reauthPassword: vi.fn(),
  },
}))

import { api } from '../../api'

const list = vi.mocked(api.listChannelWebhooks)
const create = vi.mocked(api.createChannelWebhook)

function renderWebhooks(canIssue = true) {
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <ChannelWebhooksButton channelId="channel-1" canIssue={canIssue} />
      </I18nProvider>
    </QueryClientProvider>,
  )
}

describe('channel webhooks', () => {
  beforeEach(() => {
    list.mockReset()
    create.mockReset()
    list.mockResolvedValue({ items: [] })
  })

  it('is one plain row (a count and Manage), and tells webhooks of one name apart by their dates (CA-17)', async () => {
    const hook = (id: string, createdAt: string, rotatedAt: string | null, revoked = false) => ({ id, channelId: 'channel-1', name: 'deploys', authMode: 'URL_SECRET', actorId: 'a1', actorDisplayName: 'Deploy Bot', revoked, createdAt, rotatedAt })
    list.mockResolvedValue({ items: [hook('w1', '2026-11-09T12:00:00Z', null), hook('w2', '2026-12-01T12:00:00Z', '2026-12-05T12:00:00Z'), hook('w3', '2026-10-01T12:00:00Z', null, true)] })
    renderWebhooks()
    // Revoked ones are not counted; the title is not repeated as a bar.
    expect(await screen.findByRole('heading', { name: 'Webhooks: 2' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Manage webhooks' }).textContent).toBe('Manage')
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    const dialog = await screen.findByRole('dialog', { name: 'Incoming webhooks' })
    const created = within(dialog).getAllByText(/Created /).map((node) => node.textContent)
    expect(new Set(created).size).toBe(3)
    expect(within(dialog).getByText(/Secret replaced /)).toBeTruthy()
    // The footer button closes; it does not say "Done".
    expect(within(dialog).queryByRole('button', { name: 'Done' })).toBeNull()
    expect(within(dialog).getAllByRole('button', { name: 'Close' }).length).toBeGreaterThanOrEqual(1)
  })

  it('says what to look for when the answer to a new webhook is lost, and reads the list again', async () => {
    create.mockRejectedValue(new TypeError('Failed to fetch'))
    renderWebhooks()
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'deploys' } })
    fireEvent.change(screen.getByLabelText('Author name'), { target: { value: 'Deploy Bot' } })
    const reads = list.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }))
    expect(await screen.findByText(/we do not know whether the webhook was made\. Look in the list/)).toBeTruthy()
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(reads))
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('deploys')
  })

  it('shows a secret only until the person dismisses it', async () => {
    create.mockResolvedValue({
      secret: 'shown-once',
      webhook: {
        id: 'w1',
        channelId: 'channel-1',
        name: 'deploys',
        authMode: 'URL_SECRET',
        actorId: 'a1',
        actorDisplayName: 'Deploy Bot',
        revoked: false,
        createdAt: '2026-11-09T00:00:00Z',
        rotatedAt: null,
      },
    })
    renderWebhooks()
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'deploys' } })
    fireEvent.change(screen.getByLabelText('Author name'), { target: { value: 'Deploy Bot' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }))
    // The whole address to paste, with the secret in it (CA-16).
    const url = `${window.location.origin}/v1/hooks/shown-once`
    expect(await screen.findByText(url)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    // Closing the dialog while the secret is shown is asked first; staying keeps it on screen.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    const asked = await screen.findByRole('dialog', { name: 'Did you copy the secret?' })
    fireEvent.click(within(asked).getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Did you copy the secret?' })).toBeNull())
    expect(screen.getByText(url)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'I copied it, close' }))
    expect(screen.queryByText(url)).toBeNull()
    expect(list).toHaveBeenCalled()
  })
})

describe('an admin who cannot read the channel', () => {
  it('sees the webhooks and revokes one, but cannot create or replace a credential', async () => {
    list.mockResolvedValue({
      items: [{ id: 'w1', channelId: 'channel-1', name: 'deploys', authMode: 'URL_SECRET', actorId: 'a1', actorDisplayName: 'Deploy Bot', revoked: false, createdAt: '2026-11-09T00:00:00Z', rotatedAt: null }],
    })
    renderWebhooks(false)
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    expect(await screen.findByText('deploys')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Revoke' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Rotate secret' }), 'rotating issues a new posting credential').toBeNull()
    expect(screen.queryByRole('button', { name: 'Create webhook' })).toBeNull()
    expect(screen.getByText(/can see and revoke its webhooks only/)).toBeTruthy()
  })
})

describe('integration authors', () => {
  it('are a name, with no way to start a direct message', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/w/ws/c/c1']}>
          <Routes>
            <Route
              path="/w/:workspaceId/c/:conversationId"
              element={
                <I18nProvider>
                  <AuthorCard workspaceId="ws" userId="bot" name="Deploy Bot" authorKind="INTEGRATION" />
                </I18nProvider>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(view.getByText('Deploy Bot').tagName).toBe('STRONG')
    expect(view.queryByRole('button', { name: 'Send a message' })).toBeNull()
    view.unmount()

    const person = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <I18nProvider>
            <AuthorCard workspaceId="ws" userId="human" name="Ada" authorKind="HUMAN" />
          </I18nProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(person.getByRole('button', { name: 'Ada' })).toBeTruthy()
  })
})

describe('the webhook dialog as a modal', () => {
  it('is a native modal dialog that Escape closes', async () => {
    list.mockResolvedValue({ items: [] } as never)
    const { container } = renderWebhooks()
    fireEvent.click(screen.getByRole('button', { name: /웹훅|webhooks/i }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.tagName).toBe('DIALOG')
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(container.ownerDocument.querySelector('dialog[open]')).toBeNull())
  })
})

describe('revoking and replacing a secret', () => {
  const hook = { id: 'w1', channelId: 'channel-1', name: 'deploys', authMode: 'URL_SECRET' as const, actorId: 'a1', actorDisplayName: 'Deploy Bot', revoked: false, createdAt: '2026-11-09T00:00:00Z', rotatedAt: null }
  const revoke = vi.mocked(api.revokeWebhook)
  const rotate = vi.mocked(api.rotateWebhook)
  beforeEach(() => {
    revoke.mockReset()
    rotate.mockReset()
    list.mockResolvedValue({ items: [hook] })
  })

  it('asks before revoking, and Go back revokes nothing', async () => {
    revoke.mockResolvedValue({ ...hook, revoked: true })
    renderWebhooks()
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
    expect(await screen.findByText('Revoke the webhook "deploys"? Posts with its secret are refused from now on, and it cannot be turned back on.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }))
    expect(revoke).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    const asked = await screen.findByRole('dialog', { name: 'Revoke' })
    fireEvent.click(within(asked).getByRole('button', { name: 'Revoke' }))
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('w1'))
  })

  it('asks before replacing the secret', async () => {
    rotate.mockResolvedValue({ secret: 'new-one', webhook: { ...hook, rotatedAt: '2026-11-10T00:00:00Z' } })
    renderWebhooks()
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Rotate secret' }))
    const asked = await screen.findByRole('dialog', { name: 'Rotate secret' })
    expect(rotate).not.toHaveBeenCalled()
    fireEvent.click(within(asked).getByRole('button', { name: 'Rotate secret' }))
    expect(await screen.findByText(`${window.location.origin}/v1/hooks/new-one`)).toBeTruthy()
  })
})

describe('the integration guide', () => {
  const signed = { id: 'w2', channelId: 'channel-1', name: 'builds', authMode: 'SIGNATURE' as const, actorId: 'a1', actorDisplayName: 'Build Bot', revoked: false, createdAt: '2026-11-09T00:00:00Z', rotatedAt: null }
  const calls = () => [api.createChannelWebhook, api.rotateWebhook, api.revokeWebhook].map((fn) => vi.mocked(fn))

  beforeEach(() => {
    calls().forEach((fn) => fn.mockReset())
    list.mockResolvedValue({ items: [signed] })
  })

  async function openGuide() {
    renderWebhooks()
    fireEvent.click(screen.getByRole('button', { name: 'Manage webhooks' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Integration guide' }))
    return await screen.findByRole('dialog', { name: 'Incoming webhook integration guide' })
  }

  it('opens over the management dialog, starts in the mode of the current webhook, and closing returns to the management dialog', async () => {
    const guide = await openGuide()
    expect((within(guide).getByLabelText('Authentication in the example') as HTMLSelectElement).value).toBe('SIGNATURE')
    expect(guide.textContent).toContain('X-Penfii-Signature: v1=$SIG')
    expect(guide.textContent).toContain('/v1/hooks/<WEBHOOK_ID>')
    fireEvent.click(within(guide).getByRole('button', { name: 'Back to webhooks' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Incoming webhook integration guide' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Incoming webhooks' })).toBeTruthy()
    expect(screen.getByText('builds')).toBeTruthy()
  })

  it('names the code example as a region and lets the keyboard focus it, so it can be scrolled sideways', async () => {
    const guide = await openGuide()
    const region = within(guide).getByRole('region', { name: 'Request example' })
    expect(region.tabIndex).toBe(0)
    expect(region.textContent).toContain('/v1/hooks/<WEBHOOK_ID>')
  })

  it('only changes the examples when the mode or the format is picked, and never writes anything', async () => {
    const guide = await openGuide()
    const code = () => guide.querySelector('pre code')?.textContent ?? ''
    expect(code()).not.toContain('"format"')
    fireEvent.change(within(guide).getByLabelText('Message format in the example'), { target: { value: 'markdown' } })
    expect(code()).toContain('"format":"markdown"')
    fireEvent.change(within(guide).getByLabelText('Authentication in the example'), { target: { value: 'URL_SECRET' } })
    expect(code()).toContain('/v1/hooks/<WEBHOOK_SECRET>')
    expect(code()).not.toContain('X-Penfii-Signature')
    expect(code()).toContain('X-Penfii-Delivery: <UNIQUE_DELIVERY_ID>')
    calls().forEach((fn) => expect(fn).not.toHaveBeenCalled())
    expect(list).toHaveBeenCalledTimes(1)
    // No field takes a secret or a token.
    expect(guide.querySelectorAll('input, textarea')).toHaveLength(0)
  })

  it('states the real contract: the optional format, the delivery header, the limit setting, and no invented limit', async () => {
    const guide = await openGuide()
    const text = guide.textContent ?? ''
    for (const part of ['PENFII_MESSAGE_BODY_MAX_BYTES', 'X-Penfii-Delivery', 'idempotency_conflict', 'retryAfterSeconds', '60 posts a minute', '"markdown"']) expect(text).toContain(part)
    expect(text).not.toContain('3,500')
    expect(text).not.toContain('3500')
  })

  it('copies the example, and shows it for copying by hand when the browser refuses', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const guide = await openGuide()
    fireEvent.click(within(guide).getByRole('button', { name: 'Copy example' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    expect(writeText.mock.calls[0]?.[0]).toContain('curl -X POST')
    expect(await within(guide).findByText('Copied.')).toBeTruthy()
    writeText.mockRejectedValue(new Error('denied'))
    fireEvent.click(within(guide).getByRole('button', { name: 'Copy example' }))
    expect(await within(guide).findByRole('group', { name: 'Value to copy by hand' })).toBeTruthy()
  })

  it('is closed by Escape without closing the management dialog', async () => {
    const guide = await openGuide()
    fireEvent(guide, new Event('cancel', { cancelable: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Incoming webhook integration guide' })).toBeNull())
    expect(screen.getByRole('dialog', { name: 'Incoming webhooks' })).toBeTruthy()
  })
})
