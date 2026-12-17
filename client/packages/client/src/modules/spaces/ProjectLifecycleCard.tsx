import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { SpaceLifecycleCommand } from '@penfii/contracts'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { queryKeys } from '../../queryKeys'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { LifecycleConfirm, type ImpactItem } from './LifecycleConfirm'
import { isArchived, stateOf, type LifecycleFailure } from './lifecycle'
import { useSpaceCommand } from './useSpaceCommand'

/**
 * What archiving or trashing a Project changes, counted from what the person running it can see (the counts say so).
 * Nothing is asked for until the confirmation is open.
 */
function useProjectImpact(workspaceId: string, projectId: string, enabled: boolean) {
  const board = useQuery({ ...queries.projectBoard(projectId), enabled })
  const docs = useQuery({ ...queries.docTree(workspaceId, projectId), enabled })
  const space = useQuery({ ...queries.space(workspaceId), enabled })
  const rules = useQuery({ queryKey: queryKeys.projectRuleCount(workspaceId, projectId), queryFn: () => api.listAutomationRules(workspaceId, { projectId }), enabled })
  const planning = useQuery({ ...queries.projectPlanning(projectId), enabled })
  const permissions = useQuery({ ...queries.projectPermissions(projectId), enabled })
  return {
    tickets: enabled && board.data ? board.data.columns.reduce((sum, column) => sum + column.ticketCount, 0) : null,
    docs: enabled && docs.data ? docs.data.length : null,
    channels: enabled && space.data ? space.data.channels.filter((channel) => channel.projectId === projectId).length : null,
    rules: enabled && rules.data ? rules.data.rules.filter((rule) => rule.state === 'ACTIVE').length : null,
    sprint: enabled && planning.data ? (planning.data.sprints.find((sprint) => sprint.state === 'ACTIVE')?.name ?? '') : null,
    members: enabled && permissions.data ? permissions.data.members.length : null,
  }
}

type Pending = 'archive' | 'trash' | null

/**
 * The Project settings' last card: archive (or unarchive) and move to the trash (PFI-156). Only a Project admin sees it.
 * Archiving and trashing ask first and say what changes; unarchiving runs at once. After a run the person stays on the
 * screen (archive) or goes to the Projects list (trash), with a notice that undoes it.
 */
export function ProjectLifecycleCard(props: Parameters<typeof ProjectLifecycleCardBody>[0]) {
  // The screen's texts are a catalog part (`lifecycle`): nothing is drawn until they are in.
  return <CatalogPart name="lifecycle"><ProjectLifecycleCardBody {...props} /></CatalogPart>
}

function ProjectLifecycleCardBody({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { run } = useSpaceCommand(workspaceId)
  const space = useQuery(queries.space(workspaceId))
  const project = space.data?.projects.find((item) => item.id === projectId)
  const [pending, setPending] = useState<Pending>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const impact = useProjectImpact(workspaceId, projectId, pending !== null)
  if (!project) return null
  const archived = isArchived(project)
  const name = project.name

  const failure = (kind: LifecycleFailure, fallback: string): string => {
    if (kind === 'forbidden') return t('life.failed.permission')
    if (kind === 'same') return t('life.same.archived')
    if (kind === 'changed') return t('life.changed.state')
    if (kind === 'trashed' || kind === 'gone') return t('life.changed.trashed')
    if (kind === 'uncertain') return t('life.failed.unknown')
    return fallback
  }

  const undo = (command: SpaceLifecycleCommand, expected: 'ARCHIVED' | 'TRASHED') => () => {
    void run('PROJECT', projectId, command, expected).then((result) => {
      if (!result.ok) notify({ kind: 'error', message: t('life.undo.failed') })
    })
  }

  const execute = async (command: SpaceLifecycleCommand) => {
    setBusy(true)
    setError(null)
    // A Project moved to the trash is left at once, before the lists are read again: its own screens would be told "not found".
    const result = await run('PROJECT', projectId, command, stateOf(project), command === 'trash' ? () => void navigate(`/w/${workspaceId}/projects`) : undefined)
    setBusy(false)
    if (!result.ok) {
      setError(failure(result.failure, command === 'archive' ? t('life.failed.archive') : t('life.failed.trash')))
      // A state that moved meanwhile is not run again: the card now shows the real one.
      if (result.failure === 'same' || result.failure === 'changed') setPending(null)
      return
    }
    setPending(null)
    if (command === 'archive') {
      notify({ message: t('life.done.projectArchived', { name }), action: { label: t('notice.undo'), run: undo('unarchive', 'ARCHIVED') } })
    } else {
      notify({ message: t('life.done.projectTrashed', { name }), action: { label: t('notice.undo'), run: undo('restore-from-trash', 'TRASHED') } })
    }
  }

  const unarchive = async () => {
    setBusy(true)
    setNotice(null)
    setError(null)
    const result = await run('PROJECT', projectId, 'unarchive', 'ARCHIVED')
    setBusy(false)
    if (!result.ok) {
      setError(failure(result.failure, t('life.failed.unarchive')))
      return
    }
    const separate = (space.data?.channels ?? []).filter((channel) => channel.projectId === projectId && Boolean(channel.archivedAt)).length
    const lines = [t('life.done.projectUnarchived', { name }), separate > 0 ? t('life.unarchived.channels', { count: String(separate) }) : '']
    notify({ message: lines.filter(Boolean).join(' ') })
  }

  const count = (value: number | null) => (value === null ? '…' : String(value))
  const archiveItems: ImpactItem[] = [
    {
      key: 'readonly',
      title: t('life.project.archive.readOnly', { tickets: count(impact.tickets), docs: count(impact.docs), channels: count(impact.channels) }),
      hint: t('life.project.archive.readOnlyHint'),
    },
    ...(impact.rules ? [{ key: 'automation', title: t('life.project.archive.automation', { count: String(impact.rules) }), hint: t('life.project.archive.automationHint') }] : []),
    ...(impact.sprint ? [{ key: 'sprint', title: t('life.project.archive.sprint', { name: impact.sprint }), hint: t('life.project.archive.sprintHint') }] : []),
    { key: 'people', title: t('life.project.archive.people'), hint: t('life.project.archive.peopleHint') },
  ]
  const trashItems: ImpactItem[] = [
    { key: 'hidden', title: t('life.project.trash.hidden'), hint: t('life.project.trash.hiddenHint') },
    { key: 'shared', title: t('life.project.trash.shared'), hint: t('life.project.trash.sharedHint') },
    { key: 'mirrors', title: t('life.project.trash.mirrors'), hint: t('life.project.trash.mirrorsHint') },
  ]

  return (
    <section className="permissions life-card" aria-labelledby="life-card-title">
      <h3 id="life-card-title">{t('life.card.title')}</h3>
      {error && pending === null ? <p className="board-error" role="alert">{error}</p> : null}
      {notice ? <p className="hint" role="status">{notice}</p> : null}
      <div className="life-row">
        <div>
          <strong>{archived ? t('life.project.unarchive.button') : t('life.project.archive.title')}</strong>
          <p className="hint">{archived ? t('life.project.archived.lead') : t('life.project.archive.lead')}</p>
        </div>
        {archived ? (
          <Button type="button" variant="secondary" disabled={busy} onClick={() => void unarchive()}>{t('life.project.unarchive.button')}</Button>
        ) : (
          <Button type="button" variant="secondary" disabled={busy} onClick={() => { setError(null); setPending('archive') }}>{t('life.project.archive.button')}</Button>
        )}
      </div>
      <div className="life-row">
        <div>
          <strong>{t('life.project.trash.title')}</strong>
          <p className="hint">{t('life.project.trash.lead')}</p>
        </div>
        <Button type="button" variant="secondary" disabled={busy} onClick={() => { setError(null); setPending('trash') }}>{t('life.project.trash.button')}</Button>
      </div>
      <p className="hint life-where">{t('life.card.where')}</p>
      <LifecycleConfirm
        open={pending === 'archive'}
        title={t('life.project.archive.confirmTitle', { name })}
        lead={t('life.project.archive.confirmLead')}
        items={archiveItems}
        notes={[t('life.project.archive.countNote')]}
        confirmLabel={t('life.project.archive.button')}
        busyLabel={t('life.confirm.archiving')}
        tone="primary"
        busy={busy}
        error={pending === 'archive' ? error : null}
        onConfirm={() => void execute('archive')}
        onCancel={() => setPending(null)}
      />
      <LifecycleConfirm
        open={pending === 'trash'}
        title={t('life.project.trash.confirmTitle', { name })}
        lead={impact.members === null ? t('life.project.trash.confirmLeadUnknown') : t('life.project.trash.confirmLead', { count: String(impact.members) })}
        items={trashItems}
        notes={[t('life.project.trash.keepNote'), ...(archived ? [] : [t('life.project.trash.archiveFirst')])]}
        confirmLabel={t('life.project.trash.button')}
        busyLabel={t('life.confirm.trashing')}
        tone="danger"
        busy={busy}
        error={pending === 'trash' ? error : null}
        onConfirm={() => void execute('trash')}
        onCancel={() => setPending(null)}
      />
    </section>
  )
}
