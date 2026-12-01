import { useEffect, type ReactNode } from 'react'
import { isUnauthorized } from '@penfii/api-client'
import { Navigate, useLocation } from 'react-router'
import { useI18n } from '../i18n/I18nProvider'
import { useSession } from '../modules/identity'
import { QueryError } from '../ui/QueryError'
import { rememberReturn } from './returnTo'

export function RequireAuth({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const session = useSession()
  const location = useLocation()
  const signedOut = session.isError ? isUnauthorized(session.error) : !session.isPending && !session.data
  const here = location.pathname + location.search
  // Remembered where the person was going, once, when they are sent to sign in (not while the page renders).
  useEffect(() => {
    if (signedOut) rememberReturn(here)
  }, [signedOut, here])
  // Until the server has answered, neither a sign-in form nor the page: a connection request says what is being checked.
  if (session.isPending) return <p className="center-note" role="status">{location.pathname === '/consent' ? t('consent.checking') : t('loading')}</p>
  if (session.isError) {
    if (isUnauthorized(session.error)) {
      return <Navigate to="/login" replace />
    }
    // The server could not say (the network, the server): not "signed out", so ask again instead of a sign-in form.
    return (
      <div className="center-note">
        <QueryError query={session} />
      </div>
    )
  }
  if (!session.data) {
    return <Navigate to="/login" replace />
  }
  return children
}
