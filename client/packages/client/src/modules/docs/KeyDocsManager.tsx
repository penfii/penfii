import { useEffect, useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { PinsPanel } from '../personal/PinsPanel'
import { QueryError, lostRead } from '../../ui/QueryError'

/** The pins of one project, managed exactly as on its overview; someone who may not change them is told so. */
function ProjectKeyDocs({ projectId }: { projectId: string }) {
  const { t } = useI18n()
  const pins = useQuery(queries.projectPins(projectId))
  if (pins.isPending) return <p className="hint" role="status">{t('docs.move.checking')}</p>
  if (lostRead(pins) || !pins.data) return <QueryError query={pins} message={t('pins.error')} compact />
  return (
    <>
      {pins.data.canManage ? null : <p className="hint">{t('docs.home.key.notAdmin')}</p>}
      <PinsPanel projectId={projectId} startWith="doc" />
    </>
  )
}

/**
 * PFI-079 #8: key documents are managed from the Doc home too, with the same pins as the project overview. From a
 * project's home it is that project; from the all-Docs home the person picks the project first.
 */
export function KeyDocsManager({ workspaceId, projectId, open, onClose }: { workspaceId: string; projectId: string | null; open: boolean; onClose: () => void }) {
  const { t } = useI18n()
  const selectId = useId()
  const space = useQuery({ ...queries.space(workspaceId), enabled: open && projectId === null })
  const [chosen, setChosen] = useState<string>('')
  useEffect(() => {
    if (!open) setChosen('')
  }, [open])
  const target = projectId ?? (chosen || null)
  const projects = space.data?.projects ?? []
  return (
    <Dialog open={open} title={t('docs.home.key.manage')} onClose={onClose} presentation="full">
      {projectId === null ? (
        <label className="field" htmlFor={selectId}>
          <span>{t('docs.home.key.whichProject')}</span>
          <select id={selectId} value={chosen} onChange={(event) => setChosen(event.target.value)}>
            <option value="">{t('docs.home.key.chooseProject')}</option>
            {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </label>
      ) : null}
      {projectId === null && space.isSuccess && projects.length === 0 ? <p className="hint">{t('docs.home.projects.empty')}</p> : null}
      {target ? <ProjectKeyDocs key={target} projectId={target} /> : null}
      <div className="dialog-actions"><Button variant="ghost" onClick={onClose}>{t('docs.template.close')}</Button></div>
    </Dialog>
  )
}
