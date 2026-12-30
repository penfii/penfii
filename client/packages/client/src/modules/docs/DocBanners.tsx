import type { DocPage } from '@penfii/contracts'
import { Link } from 'react-router'
import { Button } from '../../design/ui'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { DocConflict } from './DocConflict'
import { TrashBanner, type usePurgeDoc, type useRestoreDoc } from './DocTrash'
import { discardEditDraft } from './editDraft'
import type { useDocConflict } from './useDocConflict'
import type { useDocEditSession } from './useDocEditSession'
import type { useDocMoved } from './useDocMoved'

/**
 * What the Doc page says above its text, in this order: the comparison with another person's save, what stops a save,
 * where the page is now, the draft kept in this browser, and the state of the page (untitled, in the trash, read only).
 */
export function DocBanners({
  data, workspaceId, docId, viewer, scopeProjectId, notice, restoreFlow, purgeFlow, session, conflict, moved, closedBy,
}: {
  data: DocPage
  workspaceId: string
  docId: string
  viewer: string | undefined
  scopeProjectId: string | undefined
  notice: string | null
  restoreFlow: ReturnType<typeof useRestoreDoc>
  purgeFlow: ReturnType<typeof usePurgeDoc>
  session: ReturnType<typeof useDocEditSession>
  conflict: ReturnType<typeof useDocConflict>
  moved: ReturnType<typeof useDocMoved>
  /** Why the page's Project takes no writes, when it takes none. */
  closedBy: 'archived' | 'trashed' | null
}) {
  const editing = session.editing !== null
  const { problem, setProblem, draft, dirty, draftUnavailable, beginEdit, draftTick, setDraftTick, stored } = session
  const { latest, savedByName, savedAtText, conflictAgain, tooDifferent, resolving, reapply, setDiscardMineOpen, askOverwrite: setOverwriteOpen, announcement } = conflict
  const { movedByOther, setMovedByOther, movedProject, placeTree, space } = moved
  const canEdit = data.rights.edit
  const trash = data.trash
  const localDraft = !editing ? (stored?.draft ?? null) : null
  const { t, locale } = useI18n()
  return (
    <>
      {editing && problem === 'conflict' && latest ? (
        <DocConflict
          mine={draft}
          latest={latest.contentMd}
          savedBy={savedByName}
          savedAt={savedAtText}
          again={conflictAgain}
          tooDifferent={tooDifferent}
          busy={resolving}
          onApply={reapply}
          // Dropping what I wrote is said by the button and asked once more (M63).
          onDiscard={() => setDiscardMineOpen(true)}
          onOverwrite={() => setOverwriteOpen(true)}
          // My draft stays on its old base: the next save asks again instead of overwriting.
          onKeep={() => setProblem(null)}
        />
      ) : null}
      {problem === 'markers' ? <p className="doc-banner is-danger" role="alert">{t('docs.conflict.markersLeft')}</p> : null}
      {problem === 'invalid' ? <p className="doc-banner is-danger" role="alert">{t('docs.save.invalid')}</p> : null}
      {movedByOther ? (
        <p className="doc-move-notice" role="status">
          {t('docs.move.byOther', { where: movedProject(data.projectId) })}
          {data.parentId ? ` ${t('docs.move.byOtherUnder', { parent: placeTree.data?.find((node) => node.id === data.parentId)?.title || t('docs.untitled') })}` : ''}
          {' '}<button type="button" className="link-button" onClick={() => setMovedByOther(false)}>{t('docs.move.byOtherDismiss')}</button>
        </p>
      ) : null}
      {scopeProjectId !== undefined && (data.projectId ?? '') !== scopeProjectId ? (
        <p className="doc-move-notice" role="status">
          {t('docs.move.openedElsewhere')}
          {/* The project's own Docs only for someone in that project; otherwise the page opens among all documents. */}
          <Link to={data.projectId && space.data?.projects.some((project) => project.id === data.projectId) ? `/w/${workspaceId}/projects/${data.projectId}/docs?doc=${data.id}` : `/w/${workspaceId}/docs?doc=${data.id}`}>{t('docs.move.openThere')}</Link>
        </p>
      ) : null}
      {draftUnavailable ? (
        <div className="doc-banner is-warning" role="alert">
          <p>{t('docs.edit.unavailableDraft')}</p>
          <Button variant="secondary" onClick={() => void beginEdit(true)}>{t('docs.edit.discardDraft')}</Button>
        </div>
      ) : null}
      {notice ? <p className="doc-banner" role="status">{notice}</p> : null}
      <div className="visually-hidden" role="status" data-doc-announce>{announcement}</div>
      {!editing && canEdit && localDraft ? (
        <div className="doc-banner is-warning" role="status" data-draft-tick={draftTick}>
          <p>{t(localDraft.baseRevision === data.revisionNo ? 'docs.edit.draftKept' : 'docs.edit.draftKeptStale', { time: formatMessageTime(new Date(localDraft.savedAt).toISOString(), locale) })}</p>
          <div className="doc-banner-actions">
            <Button variant="secondary" onClick={() => void beginEdit()}>{t('docs.edit.draftContinue')}</Button>
            <Button variant="ghost" onClick={() => {
              // Looked up again afterwards, whether or not it could be discarded.
              const done = viewer && stored?.tab != null && stored.raw !== null ? discardEditDraft(viewer, docId, stored.tab, stored.raw) : Promise.resolve(false)
              void done.then(() => setDraftTick((n) => n + 1))
            }}>{t('docs.edit.draftDiscard')}</Button>
          </div>
        </div>
      ) : null}
      {!data.title.trim() && !editing ? <p className="doc-banner is-warning" role="status">{t('docs.untitled.notice')}</p> : null}
      {trash ? (
        <TrashBanner page={data} trash={trash} busy={restoreFlow.busy} onRestore={() => restoreFlow.restore({ id: data.id, title: data.title, projectId: data.projectId })} onPurge={() => purgeFlow.purge({ id: data.id, title: data.title })} />
      ) : !canEdit ? <p className="doc-banner">{t(closedBy === 'trashed' ? 'docs.readOnly.projectTrashed' : closedBy === 'archived' ? 'docs.readOnly.projectArchived' : 'docs.readOnly')}</p> : null}
      {/* Trashed, or the right to edit gone, while something was unsaved: it is out of sight here, not lost. */}
      {!canEdit && (localDraft || dirty) ? <p className="doc-banner is-warning" role="status">{t('docs.edit.draftWaits')}</p> : null}
    </>
  )
}
