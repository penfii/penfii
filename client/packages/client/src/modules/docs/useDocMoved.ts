import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { DocPage } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { useI18n } from '../../i18n/I18nProvider'
import { takeOwnMove } from './ownMoves'

/** Where the page is now: whether someone else moved it while it was open, and the names to say that with. */
export function useDocMoved(workspaceId: string, docId: string, data: DocPage | undefined) {
  const { t } = useI18n()
  // PFI-085 #7: the page's place (its project and parent) when it was opened. A change that this tab did not make is
  // someone else's move, and the reader is told where the page is now.
  const place = data ? `${data.projectId ?? ''}/${data.parentId ?? ''}` : null
  const seenPlace = useRef<string | null>(null)
  const [movedByOther, setMovedByOther] = useState(false)
  useEffect(() => {
    if (place === null) return
    if (seenPlace.current === null) {
      seenPlace.current = place
      // A note left from a move made before this page was open is about a change it never saw.
      takeOwnMove(docId)
      return
    }
    if (place === seenPlace.current) return
    seenPlace.current = place
    setMovedByOther(!takeOwnMove(docId))
  }, [place, docId])
  const space = useQuery(queries.space(workspaceId))
  const placeTree = useQuery({ ...queries.docTree(workspaceId, null), enabled: movedByOther })

  const movedProject = (projectId: string | null) =>
    projectId ? (space.data?.projects.find((project) => project.id === projectId)?.name ?? t('docs.move.repair.someProject')) : t('docs.home.projects.none')

  return { movedByOther, setMovedByOther, movedProject, placeTree, space }
}
