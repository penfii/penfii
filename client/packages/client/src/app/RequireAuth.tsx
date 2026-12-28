import { useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { isUnauthorized } from '@penfii/api-client'
import { Navigate, useLocation } from 'react-router'
import { useI18n } from '../i18n/I18nProvider'
import { useSession } from '../modules/identity'
import { QueryError } from '../ui/QueryError'
import { rememberReturn } from './returnTo'
import { adoptedUser, adoptUser } from './userBoundary'
import { useServerWait } from './useServerWait'

export function RequireAuth({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const session = useSession()
  const location = useLocation()
  const adopted = useAdopted(session.data?.id)
  const signedOut = session.isError ? isUnauthorized(session.error) : !session.isPending && !session.data
  const here = location.pathname + location.search
  // Remembered where the person was going, once, when they are sent to sign in (not while the page renders).
  useEffect(() => {
    if (signedOut) rememberReturn(here)
  }, [signedOut, here])
  const down = useServerWait(session)
  // Until the server has answered, neither a sign-in form nor the page: a connection request says what is being checked.
  if (down !== null) {
    return (
      <div className="center-note">
        <QueryError query={{ error: down, refetch: session.refetch }} message={t('error.serverNotAnswering')} />
      </div>
    )
  }
  if (session.isPending) return <p className="center-note" role="status">{location.pathname === '/consent' ? t('consent.checking') : t('loading')}</p>
  if (session.isError && isUnauthorized(session.error)) return <Navigate to="/login" replace />
  // Only a first read without an answer has a screen of its own: once the person is known, a later failure leaves the page as it is.
  if (session.isError && !session.data) {
    // Refused for another reason than not being signed in: said as it is, with a way to ask again.
    return (
      <div className="center-note">
        <QueryError query={session} />
      </div>
    )
  }
  if (!session.data) {
    return <Navigate to="/login" replace />
  }
  if (!adopted) return <p className="center-note" role="status">{t('loading')}</p>
  return children
}

/**
 * Whether this tab has taken the signed-in person on (`adoptUser`). Their screens must not render before: they read what
 * the person left in this browser, and before the adoption that is nothing (between sessions) or somebody else's. Done in
 * a layout effect, so nothing is painted in between. Once through, it stays through: screens that are still there while
 * the session ends are left as they are, and the person who is leaving is not taken on again.
 */
function useAdopted(userId: string | undefined): boolean {
  const [adopted, setAdopted] = useState(() => (userId !== undefined && adoptedUser() === userId ? userId : undefined))
  useLayoutEffect(() => {
    // Nobody (the cache went with the session): whoever is here next, the same person too, is taken on again.
    if (!userId) return setAdopted(undefined)
    if (adopted === userId) return
    if (adoptedUser() !== userId) adoptUser(userId)
    setAdopted(userId)
  }, [userId, adopted])
  return userId !== undefined && adopted === userId
}
