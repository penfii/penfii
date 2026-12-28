import { useCallback, useState, type FormEvent, type ReactNode } from 'react'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/** What a screen may add to the dialog: why it asks, and what happens next with each method. */
export type ReauthOptions = {
  /** Replaces the general lead sentence. */
  lead?: string
  /** Shown with the password form: what is sent again once the password is confirmed. */
  passwordNote?: ReactNode
  /** Shown with the provider buttons: the page is left and has to be come back to. */
  providerNote?: ReactNode
  /** Called right before the page is left for a provider (to keep what the person was doing). */
  beforeProviderLeave?: () => void
}

/**
 * Runs an action; when the server answers `reauth_required`, shows one dialog with the methods
 * the account can use, and retries the action after the person proved themselves with a password.
 * A provider takes the person away from the page and back to it; nothing is retried then.
 */
export function useReauth(options: ReauthOptions = {}): { run: <T>(action: () => Promise<T>) => Promise<T | undefined>; dialog: ReactNode } {
  const { t } = useI18n()
  const [pending, setPending] = useState<{ methods: string[]; retry: () => void; cancel: () => void } | null>(null)
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [leaving, setLeaving] = useState(false)

  const run = useCallback(
    async <T,>(action: () => Promise<T>): Promise<T | undefined> => {
      try {
        return await action()
      } catch (caught) {
        if (!(isApiError(caught) && caught.code === 'reauth_required')) throw caught
        const details = caught.details as { methods?: string[] } | undefined
        const methods = details?.methods ?? []
        return await new Promise<T | undefined>((resolve, reject) => {
          setPassword('')
          setError(null)
          setLeaving(false)
          setPending({
            methods,
            retry: () => {
              setPending(null)
              action().then(resolve, reject)
            },
            cancel: () => {
              setPending(null)
              resolve(undefined)
            },
          })
        })
      }
    },
    [],
  )

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api.reauthPassword(password)
      pending?.retry()
    } catch (caught) {
      setError(isApiError(caught) && caught.status === 401 ? t('reauth.wrongPassword') : t('error.generic'))
    } finally {
      setBusy(false)
    }
  }

  async function provider(key: string) {
    setError(null)
    setLeaving(true)
    try {
      const target = await api.reauthProviderStart(key, window.location.pathname + window.location.search)
      options.beforeProviderLeave?.()
      window.location.assign(target)
    } catch {
      setLeaving(false)
      setError(t('error.generic'))
    }
  }

  const providers = (pending?.methods ?? []).filter((method) => method.startsWith('provider:'))

  // A real modal dialog: focus stays inside it, Escape cancels, and focus goes back to what opened it.
  const dialog = (
    <Dialog open={pending !== null} title={t('reauth.title')} onClose={() => pending?.cancel()}>
      <p>{options.lead ?? t('reauth.lead')}</p>
      {pending?.methods.includes('password') ? (
        <form className="stack" onSubmit={(event) => void submit(event)}>
          {options.passwordNote ? <div className="reauth-note">{options.passwordNote}</div> : null}
          <label>
            {t('login.password')}
            <input type="password" autoComplete="current-password" autoFocus required value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <button type="submit" disabled={busy}>{t('reauth.confirm')}</button>
        </form>
      ) : null}
      {providers.length > 0 && options.providerNote ? <div className="reauth-note">{options.providerNote}</div> : null}
      {providers.map((method) => (
        <button key={method} type="button" className="secondary" disabled={leaving} onClick={() => void provider(method.slice('provider:'.length))}>
          {leaving ? t('reauth.leaving') : t('auth.continueWith', { provider: method.slice('provider:'.length) })}
        </button>
      ))}
      {pending?.methods.length === 0 ? <p className="form-error">{t('reauth.noMethod')}</p> : null}
      {error ? <p className="form-error">{error}</p> : null}
      <button type="button" className="secondary" onClick={() => pending?.cancel()}>{t('reauth.cancel')}</button>
    </Dialog>
  )

  return { run, dialog }
}
