import { useState } from 'react'
import { useSearchParams } from 'react-router'
import { useIsMobile } from '../../design/useIsMobile'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Tabs } from '../../design/ui'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { useProjectLive } from './live'
import { errorCode } from './ticketModel'
import { afterOwnWrite } from '../../data/ownWrites'
import { isAccessRefusal } from '../../ui/accessRefusal'
import { noteUnsent, planningScope, unsentTextsUnder, useStoredTexts, type UnsentText } from '../../app/unsent'
import { AccessEnded } from '../../ui/AccessEnded'
import { QueryError } from '../../ui/QueryError'
import { type Mode, shownAfterPlanning } from './planning/shared'
import { SprintSection } from './planning/SprintSection'
import { MilestoneSection } from './planning/MilestoneSection'

type Failure = 'generic' | 'conflict' | 'state' | null

/**
 * Planning: the Sprints and Milestones of one Project. A Sprint's Tickets are a List of the Work
 * dataset with a fixed Sprint filter while it is open; once it ends they come from the recorded
 * participation instead, because the current assignments are gone by then. Closing never changes a
 * Ticket's State.
 */
export function PlanningPage(props: Parameters<typeof PlanningPageBody>[0]) {
  // The texts are a catalog part (`report`): nothing is drawn until they are in.
  return <CatalogPart name="report"><PlanningPageBody {...props} /></CatalogPart>
}

function PlanningPageBody({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<Mode>('sprints')
  const [search, setSearch] = useSearchParams()
  const mobile = useIsMobile()
  const [failure, setFailure] = useState<Failure>(null)
  const planning = useQuery(queries.projectPlanning(projectId))
  useProjectLive(projectId)

  const shown = shownAfterPlanning(projectId)

  async function run(action: () => Promise<unknown>): Promise<boolean> {
    setFailure(null)
    try {
      // The Project socket's frame of this command does not read again what is read here after the answer.
      await afterOwnWrite(queryClient, shown, action)
      return true
    } catch (cause) {
      const code = errorCode(cause)
      setFailure(code === 'version_conflict' ? 'conflict' : code === 'invalid_sprint_state' ? 'state' : 'generic')
      return false
    }
  }

  const data = planning.data
  const refused = planning.isError ? isAccessRefusal(planning.error) : !data && planning.dataUpdatedAt > 0
  // All that was typed while the plan is refused; else what was being written for a Sprint or Milestone that is gone.
  const present = new Set(refused ? [] : [...data?.sprints ?? [], ...data?.milestones ?? []].map((item) => planningScope(projectId, item.id)))
  const texts = useStoredTexts(() => unsentTextsUnder(planningScope(projectId, '')).filter((entry) => !present.has(entry.scope)))
  // Refused, or refused and being asked again: nothing of the plan, only what the person typed and did not save.
  if (refused) {
    // With text to show, the words are about the text, as on the screen that takes this one's place when the Project closes.
    return <AccessEnded title={t(texts.length > 0 ? 'planning.unsent.title' : 'draft.closed.title')} body={t(texts.length > 0 ? 'planning.unsent.body' : 'draft.closed.body')} texts={texts} />
  }
  if (!data) {
    return planning.isError ? <QueryError query={planning} message={t('planning.error.generic')} compact /> : <p className="hint" role="status">{t('loading')}</p>
  }
  // Text that was being written for a Sprint or Milestone somebody else has deleted: its card is gone, the text is not.
  const orphaned = texts
  const gone = orphaned.length > 0 ? <DeletedDrafts texts={orphaned} onClose={() => { orphaned.forEach((entry) => noteUnsent(entry.scope, entry.part, null)) }} /> : null
  const detailId = search.get('sprintDetail')
  const linkedSprint = data.sprints.find((sprint) => sprint.id === detailId)
  const detail = mobile ? linkedSprint ?? null : null
  if (detailId && !linkedSprint) {
    return (
      <div className="planning-body">
        {gone}
        <p role="status">{t('planning.delete.sprintUnavailable')}</p>
        <Button type="button" variant="secondary" onClick={() => setSearch((current) => {
          const updated = new URLSearchParams(current)
          updated.delete('sprintDetail')
          return updated
        }, { replace: true })}>{t('planning.delete.backToPlan')}</Button>
      </div>
    )
  }
  return (
    <div className="planning-page">
      {detail ? null : (
        <Tabs
          tabs={[
            { id: 'sprints', label: t('planning.tab.sprints') },
            { id: 'milestones', label: t('planning.tab.milestones') },
          ]}
          value={mode}
          onChange={(id) => setMode(id as Mode)}
        />
      )}
      {planning.isError ? <QueryError query={planning} message={t('draft.readFailed')} compact /> : null}
      {failure ? <p className="board-error" role="alert">{t(failure === 'conflict' ? 'planning.error.conflict' : failure === 'state' ? 'planning.error.state' : 'planning.error.generic')}</p> : null}
      {gone}
      {!data.canManage ? <p className="board-note" role="note">{t('planning.readOnly')}</p> : null}
      {mode === 'sprints' || detail ? (
        <SprintSection projectId={projectId} workspaceId={workspaceId} planning={data} run={run} detail={detail} />
      ) : (
        <MilestoneSection projectId={projectId} workspaceId={workspaceId} planning={data} run={run} />
      )}
    </div>
  )
}

function DeletedDrafts({ texts, onClose }: { texts: UnsentText[]; onClose: () => void }) {
  const { t } = useI18n()
  return (
    <AccessEnded title={t('draft.gone.title')} body={t('draft.gone.body')} texts={texts}>
      <Button type="button" variant="secondary" onClick={onClose}>{t('close')}</Button>
    </AccessEnded>
  )
}
