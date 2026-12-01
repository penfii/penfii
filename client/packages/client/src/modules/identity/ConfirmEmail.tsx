import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * The confirmation request in flight per token, shared by every mount of the page: React's development double
 * effect (StrictMode) or a remount while it is on the wire must not send the single-use token twice, which would
 * answer the second request "invalid" after the first one succeeded. An entry lives only while its request is in
 * flight and is removed when it settles, so a failure does not block the next attempt and no token stays here
 * after its answer. A success is kept by the page's own state.
 */
const confirming = new Map<string, Promise<void>>()

function confirmOnce(token: string): Promise<void> {
  const pending = confirming.get(token)
  if (pending) return pending
  const started = api.confirmEmailChange(token).finally(() => {
    if (confirming.get(token) === started) confirming.delete(token)
  })
  confirming.set(token, started)
  return started
}

type State = 'working' | 'done' | 'invalid' | 'taken' | 'failed'

/**
 * What a failed confirmation means. A 409 is the server's final answer about the token (used, replaced, expired,
 * or the address went to another account), and so is any other 4xx but 429. No answer (network, aborted request),
 * 429 and 5xx say nothing about the token: the same link may work when tried again. A request whose answer was
 * lost may have succeeded on the server; trying again then reads "invalid", never a guessed success.
 */
function failureState(caught: unknown): State {
  if (!isApiError(caught)) return 'failed'
  if (caught.status === 409) return caught.code === 'account_exists' ? 'taken' : 'invalid'
  if (caught.status >= 400 && caught.status < 500 && caught.status !== 429) return 'invalid'
  return 'failed'
}

/**
 * The page the confirmation link opens (`/confirm-email#<token>`). The token is in the fragment, which
 * a browser never sends to a server; it is read once, removed from the address bar, and goes out in the
 * body of the request. No sign-in is needed: the link is the proof, and it is often opened on
 * another device. After a failure that says nothing about the token the page offers to try again with the
 * token it holds in memory (the address bar no longer has it).
 */
export function ConfirmEmailForm() {
  const { t } = useI18n()
  const [token] = useState(() => window.location.hash.slice(1))
  const [state, setState] = useState<State>(token ? 'working' : 'invalid')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname)
  }, [])

  useEffect(() => {
    if (!token) return
    let live = true
    confirmOnce(token).then(
      () => live && setState('done'),
      (caught: unknown) => live && setState(failureState(caught)),
    )
    return () => {
      live = false
    }
  }, [token, attempt])

  const retry = () => {
    setState('working')
    setAttempt((value) => value + 1)
  }

  return (
    <div className="card">
      <h1>{t('confirmEmail.title')}</h1>
      {state === 'working' ? <p role="status">{t('confirmEmail.working')}</p> : null}
      {state === 'done' ? <p role="status">{t('confirmEmail.done')}</p> : null}
      {state === 'invalid' ? <p role="alert">{t('confirmEmail.invalid')}</p> : null}
      {state === 'taken' ? <p role="alert">{t('confirmEmail.taken')}</p> : null}
      {state === 'failed' ? (
        <>
          <p role="alert">{t('confirmEmail.failed')}</p>
          <Button type="button" variant="primary" onClick={retry}>
            {t('confirmEmail.retry')}
          </Button>
        </>
      ) : null}
      {state === 'done' ? <Link to="/login">{t('reset.backToLogin')}</Link> : <Link to="/account">{t('confirmEmail.toAccount')}</Link>}
    </div>
  )
}
