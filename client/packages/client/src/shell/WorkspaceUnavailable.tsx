import { Link } from 'react-router'
import { useI18n } from '../i18n/I18nProvider'
import { unsentTexts } from '../app/unsent'
import { AccessEnded } from '../ui/AccessEnded'

/**
 * A Workspace the person cannot open: they were removed from it, it is gone, or the address is wrong. The server says
 * the same for all, so this says no more, keeps what the person was typing in it (M53) and leads to their Workspaces.
 */
export function WorkspaceUnavailable() {
  const { t } = useI18n()
  return (
    <div className="page-scroll" data-state="workspace-unavailable">
      <AccessEnded title={t('workspace.unavailable.title')} body={t('workspace.unavailable.body')} texts={unsentTexts(null)}>
        <p>
          <Link className="btn btn-secondary" to="/">{t('notFound.home')}</Link>
        </p>
      </AccessEnded>
    </div>
  )
}
