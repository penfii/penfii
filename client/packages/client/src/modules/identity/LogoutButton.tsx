import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { useI18n } from '../../i18n/I18nProvider'
import { endUserSession, holdUserReads } from '../../app/userBoundary'
import { signOutOfServer } from '../push/pushDevice'
import { queryKeys } from '../../data/queryKeys'
import type { Me } from '@penfii/contracts'
import { keptDrafts } from '../../app/keptDrafts'
import { hasOpenEdits } from '../../app/openEdits'
import { useConfirm } from '../../design/ui'
import { unsentSends } from '../conversations/useOutboundMessage'

/** `menuItem`: the button is an item of a menu (role, and focus moved by the menu's arrow keys rather than Tab). */
export function LogoutButton({ menuItem = false }: { menuItem?: boolean } = {}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const { confirm, dialog } = useConfirm()
  const signOut = () => {
    setBusy(true)
    // Read, not asked for: the button must not start a request of its own.
    const userId = queryClient.getQueryData<Me>(queryKeys.me)?.id
    holdUserReads(queryClient)
    // A sign-out that fails (the network, the server) ends the session here all the same; its failure is not an
    // unhandled rejection of the page.
    void signOutOfServer(userId).finally(() => {
      endUserSession(queryClient, { forget: true, deferClear: true })
      void navigate('/login')
    })
  }
  /** M62: a sign-out removes what is kept in this browser (a shared computer), so it names that first and asks. */
  const ask = async () => {
    const kept = keptDrafts()
    const places: string[] = ([['docs', kept.docs], ['tickets', kept.tickets], ['comments', kept.comments], ['messages', kept.messages], ['descriptions', kept.descriptions], ['fields', kept.fields]] as const)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => t(`logout.kept.${kind}`, { count: count }))
    // Changes on this screen that no draft keeps (a rule, a workflow, a description): they go too.
    if (hasOpenEdits()) places.push(t('logout.kept.open'))
    // Messages that failed or are still on their way are kept for this tab only, and go as well.
    const userId = queryClient.getQueryData<Me>(queryKeys.me)?.id
    const sends = userId ? unsentSends(userId) : 0
    const unsent = sends > 0 ? t('logout.kept.sends', { count: sends }) : undefined
    const body = places.length > 0 ? t('logout.kept.body', { places: places.join(', ') }) : unsent
    if (body === undefined) return signOut()
    const ok = await confirm({ title: t('logout.kept.title'), body, detail: places.length > 0 ? unsent : undefined, confirmLabel: t('logout.kept.confirm'), dismissLabel: t('goBack') })
    if (ok) signOut()
  }
  return (
    <>
    <button
      type="button"
      className="btn btn-secondary"
      {...(menuItem ? { role: 'menuitem', tabIndex: -1 } : {})}
      disabled={busy}
      aria-busy={busy}
      onClick={() => {
        // A second click while the sign-out is on its way would hold the reads and ask the server again.
        if (busy) return
        void ask()
      }}
    >
      {t('logout')}
    </button>
    {dialog}
    </>
  )
}
