import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { DocPage } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { retryCancelledRead } from '../../data/queryRead'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * What someone else saved while my draft was open (M51), as the edit session meets it and the comparison shows it.
 * `setNotice` says that it could not be read.
 */
export function useOtherSave(docId: string, setNotice: (text: string | null) => void) {
  const queryClient = useQueryClient()
  const { t } = useI18n()
  const [latest, setLatest] = useState<DocPage | null>(null)
  const [conflictAgain, setConflictAgain] = useState(false)
  /** The latest text is too different to be matched line by line: the choice is by side (X2-12). */
  const [tooDifferent, setTooDifferent] = useState(false)

  /** What someone else saved, for the comparison; a second newer save in the meantime is said. */
  async function loadLatest(): Promise<DocPage | null> {
    try {
      const fresh = await retryCancelledRead(() => queryClient.fetchQuery({ ...queries.doc(docId), staleTime: 0 }))
      setLatest((before) => {
        setConflictAgain(before !== null && before.revisionNo !== fresh.revisionNo)
        return fresh
      })
      return fresh
    } catch {
      setNotice(t('docs.loadError'))
      return null
    }
  }

  return { latest, setLatest, conflictAgain, setConflictAgain, tooDifferent, setTooDifferent, loadLatest }
}
