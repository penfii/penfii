import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import { endUserSession, holdUserReads } from '../../app/userBoundary'

export function LogoutButton() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  return (
    <button
      type="button"
      className="btn btn-secondary"
      disabled={busy}
      aria-busy={busy}
      onClick={() => {
        // A second click while the sign-out is on its way would hold the reads and ask the server again.
        if (busy) return
        setBusy(true)
        holdUserReads(queryClient)
        // A sign-out that fails (the network, the server) ends the session here all the same; its failure is not an
        // unhandled rejection of the page.
        void api.logout().catch(() => undefined).finally(() => {
          endUserSession(queryClient, { forget: true, deferClear: true })
          void navigate('/login')
        })
      }}
    >
      {t('logout')}
    </button>
  )
}
