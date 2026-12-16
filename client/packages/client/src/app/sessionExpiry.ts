/**
 * The session of this tab ended on its own (expired, ended elsewhere), as opposed to a sign-out the person asked for
 * (M53, SI-13). The sign-in page then says so and offers "Log in again", and leaving a draft for it does not ask
 * "save or discard": saving cannot work without a session, and the draft is kept in this browser for the return. In
 * sessionStorage, so a reload of the sign-in page still knows it; a sign-out removes it with every `penfii.*` key.
 */
const KEY = 'penfii.sessionExpired'

export function markSessionExpired(): void {
  try {
    sessionStorage.setItem(KEY, '1')
  } catch {
    // Without storage the sign-in page is the ordinary one.
  }
}

export function sessionExpired(): boolean {
  try {
    return sessionStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function clearSessionExpired(): void {
  try {
    sessionStorage.removeItem(KEY)
    sessionStorage.removeItem(SIGNED_OUT_KEY)
  } catch {
    // Nothing kept.
  }
}

/**
 * The session of this tab ended because the person signed out on purpose in another tab (M62). Unlike an expiry nothing
 * is kept: the sign-in page says "signed out" and promises nothing. In sessionStorage for the same reason as above; the
 * purge of a sign-out keeps it (it holds nothing of the person), and signing in removes it.
 */
export const SIGNED_OUT_NOTICE_KEY = 'penfii.signedOutNotice'
const SIGNED_OUT_KEY = SIGNED_OUT_NOTICE_KEY

export function markSignedOut(): void {
  try {
    sessionStorage.setItem(SIGNED_OUT_KEY, '1')
  } catch {
    // Without storage the sign-in page is the ordinary one.
  }
}

export function signedOutNotice(): boolean {
  try {
    return sessionStorage.getItem(SIGNED_OUT_KEY) === '1'
  } catch {
    return false
  }
}

/** The session is over (expired or signed out elsewhere): leaving a screen asks nothing, saving cannot work. */
export function sessionEnded(): boolean {
  return sessionExpired() || signedOutNotice()
}
