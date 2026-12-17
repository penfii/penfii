import { Suspense, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { Dialog } from '../../design/ui'
import { useElementWidth } from '../../design/useElementWidth'
import { useI18n } from '../../i18n/I18nProvider'
import { isWorkspaceManager } from '../../modules/spaces/capabilities'
import { useManagesSpaces, useWorkspaceRole } from '../../modules/spaces/useWorkspaceRole'
import { RenderBoundary } from '../../ui/RenderBoundary'
import '../settingsEntries'
import { categoryForPath, parseSettingsPath, settingsCategories, type SettingsCategory } from './registry'
import { settingsBackgroundOf } from './useOpenSettings'
import './settings.css'

/** Below this width of the modal's own box the category list and the page take turns (category → page). */
const STACK_BELOW_PX = 640

/**
 * The settings, over the screen the person is working on. The address is `/w/:id/settings/<category>`; the screen behind is
 * the one the settings were opened from (`state.settingsBackground`), still mounted, or the workspace home when the address was
 * entered directly. Choosing a category replaces the address, so Back (or Esc, or the close button) closes the modal once and
 * leaves the work as it was. Unsaved changes in a page are asked about by the page (`UnsavedBlocker`) because every way out is a navigation.
 */
export function SettingsModal({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n()
  const location = useLocation()
  const navigate = useNavigate()
  const role = useWorkspaceRole(workspaceId)
  const isManager = isWorkspaceManager(role)
  const managesSpaces = useManagesSpaces(workspaceId)
  const root = useRef<HTMLDivElement>(null)
  const width = useElementWidth(root)
  const stacked = width > 0 && width < STACK_BELOW_PX
  const [listOpen, setListOpen] = useState(false)

  const categories = useMemo(() => settingsCategories({ workspaceId, isManager, managesSpaces }), [workspaceId, isManager, managesSpaces])
  const current = categoryForPath(categories, parseSettingsPath(location.pathname)?.path ?? '')
  const background = settingsBackgroundOf(location.state)

  const close = () => {
    if (background) void navigate(-1)
    else void navigate(`/w/${workspaceId}`, { replace: true })
  }

  const here = `${location.pathname}${location.search}`
  const href = (category: SettingsCategory) => category.screen?.(workspaceId) ?? `/w/${workspaceId}/settings${category.path}`
  const linkState = (category: SettingsCategory) => (category.screen ? { returnTo: { to: here, state: location.state } } : location.state)

  const Page = current?.component
  const groups = (['mine', 'workspace'] as const).map((group) => ({ group, items: categories.filter((category) => category.group === group) })).filter((entry) => entry.items.length > 0)
  const showList = !stacked || listOpen
  const showPage = !stacked || !listOpen

  return (
    <Dialog open title={t('nav.settings')} size="lg" onClose={close} closeWithBack={false}>
      <div ref={root} className="settings-modal" data-stacked={stacked || undefined}>
        {showList ? (
          <nav className="settings-modal-nav" aria-label={t('nav.settings')}>
            {groups.map(({ group, items }) => (
              <section key={group}>
                <h3>{t(group === 'mine' ? 'settings.group.mine' : 'settings.group.workspace')}</h3>
                <ul>
                  {items.map((category) => (
                    <li key={category.id}>
                      <Link
                        to={href(category)}
                        replace={!category.screen}
                        state={linkState(category)}
                        aria-current={category.id === current?.id ? 'page' : undefined}
                        onClick={() => setListOpen(false)}
                      >
                        {t(category.label)}
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </nav>
        ) : null}
        {showPage ? (
          <div className="settings-modal-page">
            {stacked ? <button type="button" className="settings-modal-back" onClick={() => setListOpen(true)}>‹ {t('nav.settings')}</button> : null}
            {Page && current ? (
              <RenderBoundary resetKey={current.id}>
                <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
                  <Page key={current.id} workspaceId={workspaceId} categoryId={current.id} />
                </Suspense>
              </RenderBoundary>
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  )
}
