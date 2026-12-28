import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import type { ShareScope } from './ShareScopePicker'
import { projectLabel } from '../../format'

/** Where a new page is opened from: a Project's tab, under a parent page, or neither (then the person chooses). */
export type DocPlace = { projectId: string | null; underParent: boolean }

/**
 * The one rule for a new page's place, used by every way of making a page (the "+ 새 문서" draft and the new-page
 * dialog of templates and sub-pages). Opened from neither a Project nor a parent, the person chooses the place; sharing
 * with a Project proposes that Project, visibly and changeably, until the person picks a place themselves. Who can open
 * the page is never changed by the place (M42).
 */
export function useDocPlace(workspaceId: string, place: DocPlace, enabled: boolean) {
  const space = useQuery({ ...queries.space(workspaceId), enabled: enabled && workspaceId.length > 0 })
  const projects = (space.data?.projects ?? []).filter((item) => item.participating !== false && !item.archivedAt)
  const chooses = !place.underParent && place.projectId === null
  // '' = no Project; byHand: chosen by the person, then never proposed over.
  const [chosen, setChosen] = useState<{ projectId: string; byHand: boolean }>({ projectId: '', byHand: false })
  return {
    place,
    chooses,
    chosen,
    projects,
    /** The Project the page is made in, or null. */
    projectId: chooses ? (chosen.projectId || null) : place.projectId,
    name: (id: string | null) => space.data?.projects.find((item) => item.id === id)?.name ?? '',
    choose: (projectId: string) => setChosen({ projectId, byHand: true }),
    /** Starts over (a dialog opened again), proposing from the sharing it opens with. */
    reset: (scope?: ShareScope) => setChosen({ projectId: chooses && scope ? proposal(scope, projects) : '', byHand: false }),
    /** The sharing changed: propose its Project, unless the person chose the place themselves. */
    propose: (scope: ShareScope) => {
      if (!chooses) return
      setChosen((current) => current.byHand ? current : { projectId: proposal(scope, projects), byHand: false })
    },
  }
}

export type DocPlaceState = ReturnType<typeof useDocPlace>

function proposal(scope: ShareScope, projects: { id: string }[]): string {
  return scope.visibility === 'PROJECT' && scope.projectId && projects.some((item) => item.id === scope.projectId) ? scope.projectId : ''
}

/** The place of a new page: a choice, or shown as fixed when the page is opened from a Project or under a page. */
export function DocPlaceField({ state }: { state: DocPlaceState }) {
  const { t } = useI18n()
  const proposed = state.chooses && !state.chosen.byHand && state.chosen.projectId !== ''
  return (
    <div className="field doc-new-place">
      {state.chooses ? (
        <label className="field">
          <span>{t('docs.place.label')}</span>
          <select value={state.chosen.projectId} onChange={(event) => state.choose(event.target.value)}>
            <option value="">{t('docs.place.none')}</option>
            {state.projects.map((item) => <option key={item.id} value={item.id}>{projectLabel(item, state.projects)}</option>)}
          </select>
        </label>
      ) : (
        <p><strong>{t('docs.place.label')}</strong> · {state.place.underParent ? t('docs.place.underParent') : state.name(state.place.projectId)}</p>
      )}
      <p className="hint" role={proposed ? 'status' : undefined}>{t(proposed ? 'docs.place.proposed' : 'docs.place.hint')}</p>
    </div>
  )
}
