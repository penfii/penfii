import { Suspense, type ReactNode } from 'react'
import { useLocation } from 'react-router'
import { Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { RenderBoundary, RenderFailure } from '../../ui/RenderBoundary'
import { useCloseSettings } from './useOpenSettings'

/** Keeps a settings window that cannot be drawn in a dialog of its own: the screen behind it stays. */
export function SettingsBoundary({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const close = useCloseSettings(workspaceId)
  return (
    <RenderBoundary resetKey={pathname} fallback={<Dialog open title={t('nav.settings')} onClose={close} closeWithBack={false}><RenderFailure /></Dialog>}>
      {/* The window waits for its file here: waiting further out would blank the screen behind it. */}
      <Suspense fallback={null}>{children}</Suspense>
    </RenderBoundary>
  )
}
