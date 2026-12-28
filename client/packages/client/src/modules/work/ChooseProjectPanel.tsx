import { useState } from 'react'
import { useParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { ResizeHandle, type PaneControls } from '../../shell/ResizeHandle'
import { CloseIcon } from '../../design/icons'
import { liveProjects } from '../spaces/lifecycle'

/** A Ticket made from a Chat that belongs to no Project: the person chooses which Project it goes to. */
export function ChooseProjectPanel({ onChoose, onClose, pane }: { onChoose: (projectId: string) => void; onClose: () => void; pane?: PaneControls }) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const projects = liveProjects(space.data?.projects ?? []).filter((project) => project.participating !== false)
  // A viewer takes part in a Project but may not create in it: it is shown with the reason and cannot be chosen, never refused after the choice.
  const creatable = projects.filter((project) => project.canEdit !== false)
  const [chosen, setChosen] = useState('')
  return (
    <aside className="detail-panel ticket-panel create-panel" aria-label={t('work.create.title')} onKeyDown={(event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose()
    }}>
      {pane ? <ResizeHandle pane={pane} label={t('work.create.resize')} resetLabel={t('layout.resetWidth')} /> : null}
      <div className="ticket-panel-head">
        <div className="head-cluster">
          <strong className="create-heading">{t('work.create.title')}</strong>
        </div>
        <button type="button" className="icon-button panel-close" aria-label={t('work.panel.close')} onClick={onClose}><CloseIcon /></button>
      </div>
      <div className="create-body">
        {space.isPending ? <p className="hint" role="status">{t('work.panel.loading')}</p> : null}
        {space.isSuccess && creatable.length === 0 ? <p className="board-note" role="note">{projects.length > 0 ? t('work.create.pickProjectViewOnly') : t('work.create.pickProjectNone')}</p> : null}
        {creatable.length > 0 ? (
          <form
            className="create-form"
            onSubmit={(event) => {
              event.preventDefault()
              if (chosen) onChoose(chosen)
            }}
          >
            <div className="create-fields">
            <label className="field">
              <span>{t('work.create.pickProject')}</span>
              <select value={chosen} onChange={(event) => setChosen(event.target.value)} autoFocus>
                <option value="">—</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id} disabled={project.canEdit === false}>{project.canEdit === false ? t('work.create.viewOnlyProject', { name: project.name }) : project.name}</option>
                ))}
              </select>
            </label>
            </div>
            {/* The same padded footer as the full form (L16). */}
            <div className="create-footer">
              <div className="create-actions">
                <Button type="submit" disabled={!chosen}>{t('work.create.pickProjectNext')}</Button>
              </div>
            </div>
          </form>
        ) : null}
      </div>
    </aside>
  )
}
