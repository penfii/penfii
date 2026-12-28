import { useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router'
import { Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'

/**
 * A reauthentication through a provider that did not prove a new sign-in (PFI-282) comes back to the page it was
 * started on with `?auth_error=reauth_stale`. This says so there, once; the password is offered only to a person
 * who has one.
 */
export function ReauthStale() {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const identities = useQuery(queries.identities())
  if (params.get('auth_error') !== 'reauth_stale' || !identities.data) return null

  function close() {
    const kept = new URLSearchParams(params)
    kept.delete('auth_error')
    setParams(kept, { replace: true })
  }

  return (
    <Dialog open title={t('reauth.title')} onClose={close}>
      <p>{t(identities.data.hasPassword ? 'reauth.stale' : 'reauth.staleProviderOnly')}</p>
      <button type="button" onClick={close}>{t('close')}</button>
    </Dialog>
  )
}
