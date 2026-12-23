import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router'
import { setUnauthorizedHandler } from '@penfii/api-client'
import { rememberReturn } from './returnTo'
import { markSessionExpired, markSignedOut } from './sessionExpiry'
import { completeUserSessionClear, endUserSession, lastUserId, noteSessionRefused, onSignOutElsewhere, onUserChangedElsewhere, purgeUserStorage, signedOutByAnotherTab, signedOutInThisBrowser } from './userBoundary'

/**
 * How this tab learns that its session is over and what it then keeps (M53, M62):
 * - a request refused 401 after a session EXPIRED (or an administrator ended it): the person's kept text stays for their
 *   own return, and the sign-in page promises it;
 * - after the person signed out ON PURPOSE in another tab (told by `storage` at once, or by the refused request): what
 *   is kept in this browser goes as it did there, and the sign-in page says "signed out" and promises nothing;
 * - after someone else signed in in another tab (PFI-201): nothing read here stays, and the sign-in page takes the tab
 *   on as that person.
 */
export function useSessionEnd(): void {
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const pathRef = useRef(location.pathname)
  const searchRef = useRef(location.search)
  pathRef.current = location.pathname
  searchRef.current = location.search
  // The signed-in screens are gone once the sign-in page is shown: what a person who has left read can go now.
  useEffect(() => {
    if (location.pathname !== '/login') return
    completeUserSessionClear(queryClient)
    // M62: after a sign-out, a box that kept its text as it went (on leaving the screen) wrote it after the purge.
    if (signedOutInThisBrowser()) purgeUserStorage()
  }, [location.pathname, queryClient])
  useEffect(() => {
    const publicPage = (path: string) => path === '/login' || path.startsWith('/invite/') || path === '/forgot-password' || path === '/reset-password' || path === '/confirm-email'
    const ended = () => {
      const path = pathRef.current
      if (publicPage(path)) return
      if (signedOutInThisBrowser()) {
        // M62: the person signed out on purpose in another tab. Everything they kept here goes, as it did there, and
        // the sign-in page says "signed out" without promising any text.
        signedOutByAnotherTab()
        endUserSession(queryClient, { forget: true, deferClear: true })
        markSignedOut()
        void navigate('/login', { replace: true })
        return
      }
      // The session is over: nothing it fetched may reach whoever signs in next. What the person saved stays for their own return.
      // PFI-177: a browser that never had a session (a first visit, a link opened signed out) was not "expired": it gets the plain sign-in.
      const hadSession = lastUserId() !== null
      rememberReturn(path + searchRef.current)
      endUserSession(queryClient, { forget: false, deferClear: true })
      // M53: the sign-in page says the session expired; a draft being left is kept, so nothing asks to save it first.
      if (hadSession) markSessionExpired()
      void navigate('/login', { replace: true })
    }
    setUnauthorizedHandler(() => {
      noteSessionRefused()
      ended()
    })
    // A sign-out in another tab ends this one at once, not at its next refused request.
    const stop = onSignOutElsewhere(ended)
    const stopChanged = onUserChangedElsewhere(() => {
      if (publicPage(pathRef.current)) return
      endUserSession(queryClient, { forget: false, deferClear: true })
      // Leaving the earlier person's screens asks nothing: nothing can be saved for them from here any more.
      markSessionExpired()
      void navigate('/login', { replace: true })
    })
    return () => {
      setUnauthorizedHandler(null)
      stop()
      stopChanged()
    }
  }, [navigate, queryClient])
}
