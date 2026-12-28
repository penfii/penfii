import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { isUnauthorized } from '@penfii/api-client'
import { useLocation, useNavigate } from 'react-router'
import { takeReturn } from '../../app/returnTo'
import { sessionRefusedAt, signedOutHere } from '../../app/userBoundary'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'

/**
 * What the sign-in page does with a person who may already be signed in:
 *
 *  - `checking`: the server has not said yet. A person cached in this tab is not taken as an answer (the session may
 *    have ended or been revoked elsewhere); the page asks every time it opens, and shows its ordinary loading state.
 *  - `redirecting`: the session is valid. The person goes, by replacing this page (so Back does not return to it), to
 *    the place that was remembered for them or the start page.
 *  - `form`: nobody is signed in (no session, an expired or revoked one), so the form is shown.
 *  - `failed`: the server could not say (the network, the server). That is not "signed out": the page says so and offers
 *    to ask again, instead of a form that would fail the same way.
 *
 * The one answer taken without asking: the server refused this tab a moment ago (`REFUSAL_FRESH_MS`), which is why the
 * page was opened (a signed-out visit of a signed-in page). The form is shown at once.
 *
 * Right after the person signed out, in this tab or in another one of this browser (`signedOutHere`), the page shows the
 * form without asking: the server may not have ended the session yet when the page stopped waiting for the sign-out, and
 * that session must not take the person back in.
 *
 * Left alone, on purpose: a sign-in that is under way (`signingIn`, which the form reports: the form takes the person on
 * itself, with the place it remembered), and an address with `?auth_error=` (the way a provider sign-in that did not work
 * comes back with its message).
 */
export type SignInGate = {
  phase: 'checking' | 'redirecting' | 'form' | 'failed'
  /** Asks the server again (for `failed`). */
  retry: () => void
  error: unknown
  /** The form tells the page while it is signing in. */
  setSigningIn: (active: boolean) => void
}

/** How long a refusal of the server answers the sign-in page's question. */
export const REFUSAL_FRESH_MS = 5000

function refusedJustNow(queryClient: QueryClient): boolean {
  const state = queryClient.getQueryState(queryKeys.me)
  const cached = state?.status === 'error' && isUnauthorized(state.error) ? state.errorUpdatedAt : 0
  return Date.now() - Math.max(cached, sessionRefusedAt()) < REFUSAL_FRESH_MS
}

export function useSignInGate(): SignInGate {
  // Read once, when the page opens: signing in on the form (which ends the state) does not start a check here.
  const [justSignedOut] = useState(signedOutHere)
  const queryClient = useQueryClient()
  const [justRefused] = useState(() => refusedJustNow(queryClient))
  const session = useQuery({ ...queries.me(), refetchOnMount: 'always', enabled: !justSignedOut && !justRefused })
  const navigate = useNavigate()
  const location = useLocation()
  const [signingIn, setSigningIn] = useState(false)
  const left = useRef(false)
  const showsAuthError = new URLSearchParams(location.search).has('auth_error')
  // Only an answer that came after this page opened counts.
  const answered = session.isFetchedAfterMount && !session.isFetching
  const signedIn = answered && session.isSuccess && !signingIn && !showsAuthError

  useEffect(() => {
    if (!signedIn || left.current || !session.data) return
    // The remembered place is used up once and only if it was remembered for this person (see `takeReturn`).
    left.current = true
    void navigate(takeReturn('/', session.data.id), { replace: true })
  }, [signedIn, session.data, navigate])

  let phase: SignInGate['phase']
  if (signingIn || showsAuthError || justSignedOut) phase = 'form'
  else if (justRefused && !session.isFetchedAfterMount) phase = 'form'
  else if (!answered) phase = 'checking'
  else if (session.isSuccess) phase = 'redirecting'
  else if (session.isError && isUnauthorized(session.error)) phase = 'form'
  else phase = 'failed'
  return { phase, retry: () => void session.refetch(), error: session.error, setSigningIn }
}
