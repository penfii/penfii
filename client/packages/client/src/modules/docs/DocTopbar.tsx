import type { RefObject } from 'react'
import type { DocPage } from '@penfii/contracts'
import { MoreIcon } from '../../design/icons'
import { Button } from '../../design/ui'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { FavoriteButton } from '../personal/SavedButtons'
import { Popover } from '../work/Popover'
import type { DocAsidePanel } from './asidePreference'
import { DocCrumb } from './DocCrumb'
import { DocDeleteEntry, DocPlaceEntries, type PlaceAction } from './DocPlaceMenu'
import type { DocActions } from './useDocActions'
import type { useDocEditSession } from './useDocEditSession'

/** Stands for the time while the "Saved · {time}" sentence is cut around it (PFI-143). */
const SAVED_AT_MARK = '\u0001'

/**
 * "Saved · 12:57 AM" with the time kept in one piece: when the status has to wrap (a narrow bar, a large text size) it breaks
 * after the dot and never inside the time. The words are the same sentence, so what a screen reader says does not change.
 */
function SavedAt({ text, time }: { text: string; time: string }) {
  const [before = '', after = ''] = text.split(SAVED_AT_MARK)
  return <>{before}<span className="doc-status-time">{time}</span>{after}</>
}

/**
 * The bar over a Doc: where it is, and either the state of the draft with Finish and Save, or what can be done with the
 * page as it is read.
 */
export function DocTopbar({
  topbar, data, workspaceId, scopeProjectId, actions, aside, setAccessOpen, onHistory, setPlaceAction, session,
}: {
  /** The bar itself: its height and its bottom edge are measured. */
  topbar: RefObject<HTMLDivElement | null>
  actions: DocActions
  aside: DocAsidePanel
  data: DocPage
  workspaceId: string
  scopeProjectId: string | undefined
  setAccessOpen: (open: boolean) => void
  onHistory: () => void
  setPlaceAction: (action: PlaceAction) => void
  session: ReturnType<typeof useDocEditSession>
}) {
  const editing = session.editing !== null
  const { titleDraft, problem, saving, uploads, behind, dirty, canSave, finish, save, beginEdit } = session
  const canEdit = data.rights.edit
  const trash = data.trash
  const { t, locale } = useI18n()
  return (
      <div ref={topbar} className={editing ? 'doc-topbar is-editing' : 'doc-topbar'}>
        <DocCrumb workspaceId={workspaceId} docId={data.id} parentId={data.parentId} scopeProjectId={scopeProjectId} title={(editing ? titleDraft : data.title) || t('docs.untitled')} />
        {editing ? (
          <>
            <span id="doc-edit-status" role={problem !== null && problem !== 'markers' ? 'alert' : 'status'} className={['doc-status', titleDraft.trim() && problem === null && uploads.failed === 0 && !behind ? '' : 'is-warning'].filter(Boolean).join(' ')}>
              {!titleDraft.trim() ? t('docs.save.needsTitle') : saving ? t('docs.edit.savingStatus') : problem !== null && problem !== 'markers' ? t(problem === 'lost' ? 'docs.edit.lostStatus' : 'docs.edit.failedStatus') : uploads.failed > 0 ? t('composer.failedBlocksSave') : dirty ? t('docs.edit.unsaved') : <SavedAt text={t(behind ? 'docs.edit.newerSaved' : 'docs.edit.savedAt', { time: SAVED_AT_MARK })} time={formatMessageTime(data.updatedAt, locale)} />}
            </span>
            <span className="doc-actions">
              <Button variant="ghost" onClick={finish} disabled={saving}>{t('docs.edit.finish')}</Button>
              {/* A press keeps the focus in the text, so the writing goes on where it was (M39). */}
              <Button onMouseDown={(event) => event.preventDefault()} onClick={() => void save()} disabled={!canSave} title={titleDraft.trim() ? undefined : t('docs.save.needsTitle')}>{saving ? t('docs.saving') : problem === 'error' || problem === 'lost' ? t('docs.save.retry') : t('docs.save')}</Button>
              {canEdit ? (
                <Popover label={t('docs.more')} icon={<MoreIcon />} iconOnly align="end">
                  {(close) => <div className="menu-list"><LayoutToggle wide={data.fullWidth === true} busy={actions.layoutBusy} onChange={(next) => { close(); void actions.changeLayout(next) }} /></div>}
                </Popover>
              ) : null}
            </span>
          </>
        ) : (
          <span className="doc-actions">
            <Button
              variant="ghost"
              aria-expanded={aside.asSheet ? aside.sheetOpen : !aside.collapsed}
              aria-controls="doc-aside"
              title={aside.asSheet ? t('docs.aside.show') : aside.collapsed ? t('docs.aside.show') : t('docs.aside.hide')}
              onClick={() => (aside.asSheet ? aside.setSheetOpen(true) : aside.setCollapsed(!aside.collapsed))}
            >
              {aside.asSheet || aside.collapsed ? t('docs.aside.show') : t('docs.aside.hide')}
            </Button>
            {trash ? null : <FavoriteButton workspaceId={workspaceId} kind="DOC" targetId={data.id} />}
            {trash ? null : <Button variant="secondary" onClick={() => setAccessOpen(true)}>{t('docs.access.open')}</Button>}
            <Button variant="secondary" data-history-open onClick={onHistory}>{t('docs.history')}</Button>
            {canEdit ? (
              <Button variant="secondary" disabled={!data.hasUnversionedChanges || !data.title.trim() || actions.versioning} onClick={() => void actions.createVersion()}>{t('docs.version.create')}</Button>
            ) : null}
            {canEdit ? <Button data-doc-edit onClick={() => void beginEdit()}>{t('docs.edit')}</Button> : null}
            {trash ? null : <Popover label={t('docs.more')} icon={<MoreIcon />} iconOnly align="end">
              {(close) => (
                <div className="menu-list">
                  <DocPlaceEntries workspaceId={workspaceId} page={data} close={close} onAction={setPlaceAction} />
                  {canEdit ? <LayoutToggle wide={data.fullWidth === true} busy={actions.layoutBusy} onChange={(next) => { close(); void actions.changeLayout(next) }} /> : null}
                  <button type="button" onClick={() => { close(); actions.setTemplateName(data.title); actions.setTemplateOpen(true) }}>{t('docs.template.save')}</button>
                  <DocDeleteEntry page={data} close={close} onAction={setPlaceAction} />
                </div>
              )}
            </Popover>}
          </span>
        )}
      </div>
  )
}

/** The "Full width" menu item: a check item, on while the page is shown across the whole space between the panels. */
function LayoutToggle({ wide, busy, onChange }: { wide: boolean; busy: boolean; onChange: (next: boolean) => void }) {
  const { t } = useI18n()
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={wide} className="doc-layout-toggle" disabled={busy} onClick={() => onChange(!wide)}>
      {t('docs.layout.fullWidth')}
      {/* The mark goes at the end, so the item's text begins where the others' do (X2-06). */}
      <span className="doc-layout-check" aria-hidden="true">{wide ? '✓' : ''}</span>
    </button>
  )
}
