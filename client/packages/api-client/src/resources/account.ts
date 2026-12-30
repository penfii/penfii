import type { Me, ServerInfo, InvitationTeamOutcome } from '@penfii/contracts'
import type { InvitationPreview, AuthProvider, IdentitiesView, AuthOptions, MfaStatus, MfaSetup, SessionsView, ConsentView, OAuthGrant } from '../types'
import { ApiError, LOGOUT_WAIT_MS, MFA_CODE_INVALID, isRecord, request } from '../transport'
import { normalizeServerInfo, normalizeMe, recoveryCodes, fetchAuthOptions } from '../normalize'

export const accountApi = {
    serverInfo(): Promise<ServerInfo> {
      return request('/v1/server-info').then(normalizeServerInfo)
    },
    /** `code` (an authenticator or recovery code) is sent on the second step of an account with two-step verification: the first answer is 401 `mfa_required`. */
    login(body: { email: string; password: string; code?: string; keepSignedIn?: boolean }): Promise<void> {
      return request('/v1/session/login', { method: 'POST', body }).then(() => undefined)
    },
    /** Asks for a password reset mail. The answer is the same whether or not the address has an account; 404 when the server sends no e-mail. */
    requestPasswordReset(email: string): Promise<void> {
      return request('/v1/auth/password-reset/request', { method: 'POST', body: { email } }).then(() => undefined)
    },
    /** Sets a new password with the token of a reset link (409 `reset_token_invalid` when the link is used, replaced or expired). Every session of the account ends. */
    confirmPasswordReset(token: string, password: string): Promise<void> {
      return request('/v1/auth/password-reset/confirm', { method: 'POST', body: { token, password } }).then(() => undefined)
    },
    /**
     * Waits at most `LOGOUT_WAIT_MS` for the server: a sign-out that never answers is abandoned (it rejects with an abort
     * error, like a network failure) so the page does not stay waiting on it. Not repeated; the server's contract is the same.
     */
    logout(options: { keepalive?: boolean; sessionId?: string } = {}): Promise<void> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), LOGOUT_WAIT_MS)
      const body = options.sessionId ? { sessionId: options.sessionId } : {}
      return request('/v1/session/logout', { method: 'POST', body, signal: controller.signal, keepalive: options.keepalive, quiet: true })
        .then(() => undefined)
        .finally(() => clearTimeout(timer))
    },
    me(): Promise<Me> {
      return request('/v1/me').then(normalizeMe)
    },
    updateMe(body: {
      displayName: string
      email: string
      currentPassword?: string
      newPassword?: string | null
    }): Promise<Me> {
      // With a current password, a 401 means that password was wrong, not that the session ended.
      return request('/v1/me', { method: 'PATCH', body, answersUnauthorized: body.currentPassword !== undefined }).then(normalizeMe)
    },
    updateProfile(body: {
      displayName: string
      jobTitle?: string | null
      timeZone?: string | null
      statusEmoji?: string | null
      statusText?: string | null
      statusClearAt?: string | null
    }): Promise<Me> {
      return request('/v1/me/profile', { method: 'PATCH', body }).then(normalizeMe)
    },
    /** The language of e-mail and push, and nothing else of the account. The screen's language is the browser's own. */
    setMyLocale(locale: 'ko-KR' | 'en-US'): Promise<{ locale: string; notificationLocale: string }> {
      return request('/v1/me/locale', { method: 'PUT', body: { locale } }) as Promise<{ locale: string; notificationLocale: string }>
    },
    uploadAvatar(file: Blob): Promise<void> {
      return request('/v1/me/avatar', {
        method: 'PUT',
        rawBody: file,
        contentType: file.type || 'image/jpeg',
      }).then(() => undefined)
    },
    deleteAvatar(): Promise<void> {
      return request('/v1/me/avatar', { method: 'DELETE' }).then(() => undefined)
    },
    authProviders(): Promise<AuthProvider[]> {
      return fetchAuthOptions().then((options) => options.providers)
    },
    /** The providers on offer and the long-session policy (an older server that does not say offers none). */
    authOptions(): Promise<AuthOptions> {
      return fetchAuthOptions()
    },
    authStart(
      provider: string,
      body: { intent: 'login' | 'invite' | 'link'; invitationToken?: string; returnTo?: string; keepSignedIn?: boolean },
    ): Promise<string> {
      return request(`/v1/auth/${encodeURIComponent(provider)}/start`, { method: 'POST', body }).then((payload) => {
        if (!isRecord(payload) || typeof payload.url !== 'string') throw new ApiError(500, 'invalid_response', 'Expected a provider URL')
        return payload.url
      })
    },
    /** Mails a confirmation link to a new address; the account keeps its address until the link is opened. 409 `email_change_unavailable` when the server sends no e-mail. */
    requestEmailChange(email: string): Promise<{ email: string; expiresAt: string }> {
      return request('/v1/me/email-change', { method: 'POST', body: { email } }) as Promise<{ email: string; expiresAt: string }>
    },
    /** The e-mail change that waits for its link, or null. */
    pendingEmailChange(): Promise<{ email: string; expiresAt: string } | null> {
      return request('/v1/me/email-change').then((payload) => (isRecord(payload) && typeof payload.email === 'string' ? (payload as { email: string; expiresAt: string }) : null))
    },
    /** Uses the link mailed to the new address (409 `email_change_token_invalid` when it is used, replaced or expired). */
    confirmEmailChange(token: string): Promise<void> {
      return request('/v1/auth/email-change/confirm', { method: 'POST', body: { token } }).then(() => undefined)
    },
    reauthPassword(password: string): Promise<void> {
      return request('/v1/me/reauth/password', { method: 'POST', body: { password } }).then(() => undefined)
    },
    reauthProviderStart(provider: string, returnTo: string): Promise<string> {
      return request(`/v1/me/reauth/${encodeURIComponent(provider)}/start`, { method: 'POST', body: { returnTo } }).then((payload) => {
        if (!isRecord(payload) || typeof payload.url !== 'string') throw new ApiError(500, 'invalid_response', 'Expected a provider URL')
        return payload.url
      })
    },
    identities(): Promise<IdentitiesView> {
      return request('/v1/me/identities') as Promise<IdentitiesView>
    },
    unlinkIdentity(provider: string): Promise<void> {
      return request(`/v1/me/identities/${encodeURIComponent(provider)}`, { method: 'DELETE' }).then(() => undefined)
    },
    removePassword(): Promise<void> {
      return request('/v1/me/password', { method: 'DELETE' }).then(() => undefined)
    },
    mfaStatus(): Promise<MfaStatus> {
      return request('/v1/me/mfa') as Promise<MfaStatus>
    },
    /** Starts the setup: a new secret that protects nothing until `mfaEnable`. Needs a recent proof (`reauth_required`). */
    mfaSetup(): Promise<MfaSetup> {
      return request('/v1/me/mfa/setup', { method: 'POST' }) as Promise<MfaSetup>
    },
    /** A wrong code is 401 `mfa_code_invalid` here and is an answer; any other 401 means the session ended. Returns the recovery codes, once. */
    mfaEnable(code: string): Promise<string[]> {
      return request('/v1/me/mfa/enable', { method: 'POST', body: { code }, answersUnauthorizedCode: MFA_CODE_INVALID }).then(recoveryCodes)
    },
    mfaDisable(code: string): Promise<void> {
      return request('/v1/me/mfa/disable', { method: 'POST', body: { code }, answersUnauthorizedCode: MFA_CODE_INVALID }).then(() => undefined)
    },
    mfaRecoveryCodes(code: string): Promise<string[]> {
      return request('/v1/me/mfa/recovery-codes', { method: 'POST', body: { code }, answersUnauthorizedCode: MFA_CODE_INVALID }).then(recoveryCodes)
    },
    sessions(): Promise<SessionsView> {
      return request('/v1/me/sessions') as Promise<SessionsView>
    },
    revokeSession(id: string): Promise<void> {
      return request(`/v1/me/sessions/${id}`, { method: 'DELETE' }).then(() => undefined)
    },
    revokeOtherSessions(): Promise<void> {
      return request('/v1/me/sessions', { method: 'DELETE' }).then(() => undefined)
    },
    consentRequest(id: string): Promise<ConsentView> {
      return request(`/v1/oauth/requests/${id}`) as Promise<ConsentView>
    },
    consentDecision(id: string, body: { approve: boolean; scopes?: string[] }): Promise<string> {
      return request(`/v1/oauth/requests/${id}/decision`, { method: 'POST', body }).then((payload) => {
        if (!isRecord(payload) || typeof payload.redirectTo !== 'string') throw new ApiError(500, 'invalid_response', 'Expected a redirect')
        return payload.redirectTo
      })
    },
    oauthGrants(): Promise<OAuthGrant[]> {
      return request('/v1/me/oauth-grants').then((payload) => (isRecord(payload) && Array.isArray(payload.items) ? (payload.items as OAuthGrant[]) : []))
    },
    revokeOAuthGrant(id: string): Promise<void> {
      return request(`/v1/me/oauth-grants/${id}`, { method: 'DELETE' }).then(() => undefined)
    },
    revokeAllOAuthGrants(): Promise<void> {
      return request('/v1/me/oauth-grants', { method: 'DELETE' }).then(() => undefined)
    },
    // What the link is for, before anyone signs in: the invited e-mail, the workspace, and whether that e-mail has an account.
    previewInvitation(token: string): Promise<InvitationPreview> {
      return request('/v1/invitations/preview', { method: 'POST', body: { token } }).then((payload) => {
        if (!isRecord(payload) || typeof payload.email !== 'string') throw new ApiError(500, 'invalid_response', 'Expected an invitation')
        return {
          email: payload.email,
          workspaceName: typeof payload.workspaceName === 'string' ? payload.workspaceName : '',
          role: typeof payload.role === 'string' ? payload.role : 'MEMBER',
          accountExists: payload.accountExists === true,
        }
      })
    },
    acceptInvitation(body: { token: string; displayName: string; password?: string }): Promise<{ workspaceId: string | null; team: InvitationTeamOutcome | null }> {
      return request('/v1/invitations/accept', { method: 'POST', body }).then((payload) => {
        const team = isRecord(payload) && isRecord(payload.team) ? payload.team : null
        return {
          workspaceId: isRecord(payload) && typeof payload.workspaceId === 'string' ? payload.workspaceId : null,
          team:
            team && typeof team.teamName === 'string' && (team.status === 'JOINED' || team.status === 'ARCHIVED' || team.status === 'GONE')
              ? { teamId: typeof team.teamId === 'string' ? team.teamId : null, teamName: team.teamName, status: team.status }
              : null,
        }
      })
    },
}
