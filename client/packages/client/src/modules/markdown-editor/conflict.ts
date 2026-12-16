import { useMemo } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { hasMarkers, type MergeLabels } from './mergeText'
import { reapplyKeepingRestricted, type Reapplied } from './restrictedMerge'

/**
 * The conflict choice of a short text (ticket description, comment, Doc comment, message), M63: the same merge as a Doc,
 * hidden references carried, overlaps marked with the Editor's own labels, which also keep Save refused until settled.
 */
export function useShortConflict(): {
  labels: MergeLabels
  reapply: (base: string, mine: string, latest: string) => Reapplied
  marked: (text: string) => boolean
} {
  const { t } = useI18n()
  return useMemo(() => {
    const labels = { mine: t('mdEditor.conflict.markerMine'), middle: '=======', theirs: t('mdEditor.conflict.markerTheirs') }
    return {
      labels,
      reapply: (base: string, mine: string, latest: string) => reapplyKeepingRestricted(base, mine, latest, labels),
      marked: (text: string) => hasMarkers(text, labels),
    }
  }, [t])
}
