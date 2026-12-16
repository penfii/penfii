import { Link, useParams } from 'react-router'
import { useI18n } from '../i18n/I18nProvider'

/**
 * An address inside a workspace that names no page (L19). It is drawn in the workspace's frame, so the rail and the
 * sidebar stay, with the reason in one sentence and the ways on. The sentence covers both a wrong address and a page
 * that is not open to the reader, so it never tells whether something hidden is there.
 */
export function WorkspaceNotFoundPage() {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  return (
    <div className="page-scroll workspace-not-found" data-state="not-found">
      <header className="page-intro">
        <h1>{t('notFound')}</h1>
        <p className="hint">{t('notFound.workspace.reason')}</p>
        <p className="row-actions">
          <Link className="btn btn-primary" to={`/w/${workspaceId}`}>{t('notFound.workspace.home')}</Link>
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/search`}>{t('notFound.workspace.search')}</Link>
        </p>
      </header>
    </div>
  )
}
