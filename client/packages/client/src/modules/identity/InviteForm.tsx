import { useEffect, useState, type FormEvent } from 'react'
import type { InvitationTeamOutcome } from '@penfii/contracts'
import { passwordReasonKey } from './passwordReason'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { rememberReturn, takeReturn } from '../../app/returnTo'
import { useI18n } from '../../i18n/I18nProvider'
import { errorText } from '../../ui/errorText'
import { useSession } from './useSession'
import { useReauth } from './reauth'
import { JoinedCard } from './InviteJoined'
import { ProviderButtons, useAuthRedirectError } from './ProviderButtons'
import { queries } from '../../data/queries'
import { Button } from '../../design/ui'
import { holdUserReads, purgeUserStorage } from '../../app/userBoundary'
import { signOutOfServer } from '../push/pushDevice'
import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { LABEL_MAX } from '../../ui/labelRule'
import { QueryError, lostRead } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

/**
 * A link that opens no invitation: it ran out, was cancelled, was replaced by a newer link, or is not
 * an invitation link at all. The server answers all of these alike (so the page cannot be used to probe
 * for invitations), and so does this page: it says what to do, which is to ask for a new link.
 */
function InviteUnusable() {
  const { t } = useI18n()
  return (
    <div className="center-note" role="alert">
      <h1>{t('invite.unusable.title')}</h1>
      <p>{t('invite.unusable.body')}</p>
    </div>
  )
}

export function InviteForm({ token }: { token: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [displayName, setDisplayName] = useState('')
  const [password, setPassword] = useState('')
  const [joined, setJoined] = useState<string | null | undefined>(undefined)
  const [teamOutcome, setTeamOutcome] = useState<InvitationTeamOutcome | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const session = useSession()
  const queryClient = useQueryClient()
  const reauth = useReauth()
  const signedIn = session.data
  const redirectError = useAuthRedirectError()
  const preview = useQuery(queries.invitationPreview(token))

  // Back from signing in (a provider round trip does not pass through the login form): the note is used up.
  useEffect(() => {
    if (signedIn) takeReturn()
  }, [signedIn])

  if (preview.isPending || session.isPending) return <p className="center-note">{t('loading')}</p>
  if (lostRead(preview) || !preview.data) {
    return isApiError(preview.error) && preview.error.status === 404 ? <InviteUnusable /> : <QueryError query={preview} />
  }
  const invitation = preview.data
  const forAccount = signedIn?.email.toLowerCase() === invitation.email.toLowerCase()

  async function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget as HTMLElement)) return
    setBusy(true)
    setError(null)
    try {
      // An invitation to OWNER or ADMIN asks a signed-in person to confirm it is them first.
      const accepted = await reauth.run(() =>
        api.acceptInvitation({
          token,
          displayName: invitation.accountExists && signedIn ? signedIn.displayName : displayName,
          password: signedIn ? undefined : password,
        }),
      )
      if (!accepted) return
      setTeamOutcome(accepted.team)
      setJoined(accepted.workspaceId)
    } catch (caught) {
      const reason = passwordReasonKey(caught)
      setError(reason ? t(reason) : noAnswer(caught) ? t('lost.done') : errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    } finally {
      setBusy(false)
    }
  }

  // The invitation is kept for this tab while the person signs in, then this page opens again.
  function signInToAccept() {
    rememberReturn(`/invite/${token}`)
    void navigate('/login')
  }

  function switchAccount() {
    rememberReturn(`/invite/${token}`)
    const userId = signedIn?.id
    // A sign-out like the button's: nothing reads for the earlier person from here, and their push goes with them.
    holdUserReads(queryClient)
    purgeUserStorage()
    void signOutOfServer(userId).finally(() => window.location.assign(`/invite/${token}`))
  }

  if (joined !== undefined) {
    return <JoinedCard outcome={teamOutcome} onContinue={() => void navigate(joined ? `/w/${joined}` : '/')} />
  }

  const lead = <p className="hint">{t('invite.for', { email: invitation.email, workspace: invitation.workspaceName })}</p>

  if (signedIn && !forAccount) {
    return (
      <div className="card">
        <h1>{t('invite.title')}</h1>
        {lead}
        <p>{t('invite.wrongAccount', { email: invitation.email, current: signedIn.email })}</p>
        <Button type="button" variant="secondary" onClick={switchAccount}>
          {t('invite.switchAccount')}
        </Button>
      </div>
    )
  }

  if (!signedIn && invitation.accountExists) {
    return (
      <div className="card">
        <h1>{t('invite.title')}</h1>
        {lead}
        <p>{t('invite.signInFirst', { email: invitation.email })}</p>
        <Button type="button" onClick={signInToAccept}>
          {t('invite.signIn')}
        </Button>
      </div>
    )
  }

  // The dialog stays outside the form: a portal's submit event would bubble into the form's handler.
  return (
    <>
    <form className="card" onSubmit={(event) => void onSubmit(event)}>
      <h1>{t('invite.title')}</h1>
      {lead}
      {signedIn ? (
        <p className="hint">{t('invite.asSignedIn', { email: signedIn.email })}</p>
      ) : (
        <>
          <label>
            {t('invite.displayName')}
            <CountedInput required value={displayName} limit={LABEL_MAX} onChange={(event) => setDisplayName(event.target.value)} />
          </label>
          {/* The address this account is made for, so a password manager saves the new password with it. */}
          <input className="visually-hidden" type="email" name="email" autoComplete="username" readOnly tabIndex={-1} aria-hidden="true" value={invitation.email} />
          <label>
            {t('invite.password')}
            <input name="password" type="password" autoComplete="new-password" required minLength={15} value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <small className="hint">{t('password.rule')}</small>
        </>
      )}
      {error ?? redirectError ? <p className="form-error">{error ?? redirectError}</p> : null}
      <Button type="submit" disabled={busy}>
        {t('invite.submit')}
      </Button>
      {signedIn ? null : <ProviderButtons intent="invite" invitationToken={token} returnTo="/invite/joined" />}
    </form>
    {reauth.dialog}
    </>
  )
}
