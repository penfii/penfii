import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ listInvitations: vi.fn(), revokeInvitation: vi.fn(), reissueInvitation: vi.fn() }))
vi.mock('../../api', () => ({ api }))
vi.mock('../../shell/WorkspaceShell', () => ({ OpenCreate: () => null }))

import type { InvitationCreated } from '@penfii/contracts'
import { InvitationsSection } from './InvitationsSection'
import { InviteResult } from './InviteResult'
import { renderWithProviders } from '../../test/renderWithProviders'

function row(over: object) {
  return {
    id: 'i1', email: 'a@example.com', role: 'MEMBER', status: 'PENDING', expiresAt: '2026-11-10T00:00:00Z', createdAt: '2026-11-03T00:00:00Z',
    createdBy: 'u1', createdByName: 'Owner', acceptedAt: null, revokedAt: null, teamId: null, teamName: null, teamStatus: null,
    emailStatus: null, emailAttemptedAt: null, emailError: null, ...over,
  }
}

const SERVICE_LINK = 'https://penfii.example.com/invite/tok-123'
const created = (over: Partial<InvitationCreated> = {}): InvitationCreated => ({ id: 'i1', email: 'a@example.com', role: 'MEMBER', expiresAt: '2026-12-10T00:00:00Z', inviteLink: SERVICE_LINK, reissued: true, emailStatus: 'NOT_CONFIGURED', ...over })

beforeEach(() => localStorage.setItem('penfii.locale', 'en-US'))
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('the e-mail delivery of invitations', () => {
  it('shows how each link was delivered and why a mail failed, without calling a failed mail a failed invitation', async () => {
    api.listInvitations.mockResolvedValue([
      row({ id: 'i1', email: 'sent@example.com', emailStatus: 'SENT' }),
      row({ id: 'i2', email: 'failed@example.com', emailStatus: 'FAILED', emailError: 'the SMTP server refused the message' }),
      row({ id: 'i3', email: 'link@example.com', emailStatus: 'NOT_CONFIGURED' }),
      row({ id: 'i4', email: 'old@example.com' }),
    ])
    renderWithProviders(<InvitationsSection workspaceId="w1" viewerRole="OWNER" />)
    expect(await screen.findByText('Sent')).toBeTruthy()
    expect(screen.getByText('Failed')).toBeTruthy()
    expect(screen.getByText('the SMTP server refused the message')).toBeTruthy()
    expect(screen.getByText('Link only')).toBeTruthy()
    // All four are still pending.
    expect(screen.getAllByText('Pending')).toHaveLength(4)
  })

  it('makes a new link for an open invitation, shows it once and offers it only where the server allows it', async () => {
    api.listInvitations.mockResolvedValue([
      row({ id: 'i1', email: 'a@example.com' }),
      row({ id: 'i2', email: 'late@example.com', status: 'EXPIRED' }),
      row({ id: 'i6', email: 'replaced@example.com', status: 'EXPIRED', revokedAt: '2026-11-11T00:00:00Z' }),
      row({ id: 'i3', email: 'done@example.com', status: 'ACCEPTED' }),
      row({ id: 'i4', email: 'gone@example.com', status: 'REVOKED' }),
      row({ id: 'i5', email: 'admin@example.com', role: 'ADMIN' }),
    ])
    api.reissueInvitation.mockResolvedValue(created({ emailStatus: 'FAILED', emailError: 'TLS to the SMTP server failed' }))
    renderWithProviders(<InvitationsSection workspaceId="w1" viewerRole="ADMIN" />)
    await screen.findByText('a@example.com')
    // Pending and expired ones, for plain members only (an admin does not re-issue an admin invitation).
    expect(screen.getByRole('button', { name: 'New link a@example.com' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'New link late@example.com' })).toBeTruthy()
    // An expired invitation that a newer one replaced is closed.
    expect(screen.queryByRole('button', { name: 'New link replaced@example.com' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New link done@example.com' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New link gone@example.com' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'New link admin@example.com' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'New link a@example.com' }))
    fireEvent.click(await screen.findByRole('button', { name: 'New link' }))
    await waitFor(() => expect(api.reissueInvitation).toHaveBeenCalledWith('w1', 'i1'))
    const link = (await screen.findByLabelText('Invitation link')) as HTMLInputElement
    // The link is the server's, built from the service address; the address of this page plays no part.
    expect(link.value).toBe(SERVICE_LINK)
    expect(link.value.startsWith(window.location.origin)).toBe(false)
    expect(screen.getByText(/could not be sent \(TLS to the SMTP server failed\)/)).toBeTruthy()
    expect(screen.getByText(/The previous link no longer works/)).toBeTruthy()
  })
})

describe('why a mail failed, in the reader’s language', () => {
  it('gives the known reasons a text and any other a general one, never the server’s words', async () => {
    localStorage.setItem('penfii.locale', 'ko-KR')
    api.listInvitations.mockResolvedValue([
      row({ id: 'i1', email: 'a@example.com', emailStatus: 'FAILED', emailError: 'no usable service address for the link' }),
      row({ id: 'i2', email: 'b@example.com', emailStatus: 'FAILED', emailError: 'something new' }),
    ])
    renderWithProviders(<InvitationsSection workspaceId="w1" viewerRole="OWNER" />)
    expect(await screen.findByText('서버의 서비스 주소로 링크를 만들 수 없음')).toBeTruthy()
    expect(screen.getByText('메일 서버 오류')).toBeTruthy()
    expect(screen.queryByText(/usable service|something new/)).toBeNull()
  })

  it('speaks of a link below only when there is one', () => {
    renderWithProviders(<InviteResult invitation={created({ inviteLink: undefined, linkProblem: 'public_url_loopback', emailStatus: 'FAILED', emailError: 'no usable service address for the link' })} />)
    expect(screen.queryByText(/could not be sent/)).toBeNull()
    expect(screen.getByRole('alert')).toBeTruthy()
  })
})

describe('the invitation link after creating one', () => {
  it('is shown and copied whether or not the server sends e-mail', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    renderWithProviders(<InviteResult invitation={created({ reissued: false })} />)
    expect(screen.getByText('Invitation created.')).toBeTruthy()
    // No e-mail is not a warning: the person is told what to do with the link.
    expect(screen.getByText('Copy the link below and pass it to the invited person.')).toBeTruthy()
    expect(screen.getByText(/Invited: a@example.com \(Member\)/)).toBeTruthy()
    expect(screen.getByText(/Valid until/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SERVICE_LINK))
    expect(await screen.findByText(/Link copied/)).toBeTruthy()
    cleanup()
    renderWithProviders(<InviteResult invitation={created({ reissued: false, emailStatus: 'SENT' })} />)
    expect(screen.getByText(/e-mail was sent to a@example.com/)).toBeTruthy()
    expect(screen.getByLabelText('Invitation link')).toBeTruthy()
  })

  it('offers the link to copy by hand when the browser refuses the clipboard', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true })
    renderWithProviders(<InviteResult invitation={created({ reissued: false })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    const hand = (await screen.findByRole('textbox', { name: 'Value to copy by hand' })) as HTMLTextAreaElement
    expect(hand.value).toBe(SERVICE_LINK)
    expect(await screen.findByText(/Could not copy/)).toBeTruthy()
  })

  it('says what the operator has to set up when the server cannot make a link, and shows no link', () => {
    for (const problem of ['public_url_not_set', 'public_url_loopback', 'public_url_insecure_http', 'public_url_invalid', 'link_not_recoverable'] as const) {
      const { container } = renderWithProviders(<InviteResult invitation={created({ reissued: false, inviteLink: undefined, linkProblem: problem, emailStatus: 'FAILED', emailError: 'no usable service address for the link' })} />)
      expect(screen.queryByLabelText('Invitation link')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toMatch(problem === 'link_not_recoverable' ? /not kept/ : /PENFII_PUBLIC_URL/)
      expect(container.textContent).not.toContain('/invite/')
      cleanup()
    }
  })

  it('says that a mail is on its way and reads the list again only while one is', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      api.listInvitations
        .mockResolvedValueOnce([row({ emailStatus: 'PENDING' })])
        .mockResolvedValue([row({ emailStatus: 'SENT' })])
      renderWithProviders(<InvitationsSection workspaceId="w1" viewerRole="OWNER" />)
      expect(await screen.findByText('Sending')).toBeTruthy()
      await vi.advanceTimersByTimeAsync(3000)
      expect(await screen.findByText('Sent')).toBeTruthy()
      expect(api.listInvitations).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(api.listInvitations).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not call a mail that is on its way "link only", and keeps the link', async () => {
    renderWithProviders(<InviteResult invitation={created({ emailStatus: 'PENDING' })} />)
    expect(await screen.findByText('The email is being sent. Check the invitation list for the result. You can share the link now.')).toBeTruthy()
    expect(screen.getByDisplayValue(SERVICE_LINK)).toBeTruthy()
  })

  it('offers to read the list again when it could not be read', async () => {
    api.listInvitations.mockRejectedValueOnce(new Error('down')).mockResolvedValue([row({})])
    renderWithProviders(<InvitationsSection workspaceId="w1" viewerRole="OWNER" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('a@example.com')).toBeTruthy()
  })
})
