import { useCallback, useRef, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useParams } from 'react-router'
import { focusMainRegion } from '../design/focusMain'
import { useIsMobile } from '../design/useIsMobile'
import { useUserSocket } from '../modules/attention/useUserSocket'
import { ShortcutHelpProvider } from '../modules/help/ShortcutHelp'
import { usePushNavigation } from '../modules/push/registerServiceWorker'
import { RichTextEnvProvider } from '../modules/references/RichTextEnvProvider'
import { HomeShortcuts } from '../mobile/RootScreens'
import { MobileShell } from '../mobile/MobileShell'
import { resolveScreen, showsPageOnPhone } from '../mobile/routes'
import { VaultScreen } from '../mobile/VaultScreen'
import { WorkspaceUnavailable } from './WorkspaceUnavailable'
import { NotFoundState } from '../ui/NotFoundState'
import { useActiveWorkspace } from './account'
import { CreateProvider } from './create'
import { DetailPanel } from './DetailPanel'
import { QuickJump } from './QuickJump'
import { usePaneWidth } from './usePaneWidth'
import { useSlotElements } from './stableSlots'
import { WorkspaceShell, type ShellSection } from './WorkspaceShell'
import { NAV_AREAS, activeArea } from './navAreas'
import { useDocumentTitle } from './documentTitle'
import { useI18n } from '../i18n/I18nProvider'
import { FacesProvider } from '../modules/people/faces'

/**
 * The application shell. It owns everything that must outlive the window being resized across the phone width: the
 * providers, the realtime socket, the page and the Detail Panel. The desktop frame (`WorkspaceShell`) and the phone
 * frame (`MobileShell`) only draw the chrome around them and say where the page and the panel go. A viewport change is
 * not a navigation, so it does not remount the page (an unsaved document, a ticket description, a form).
 */
export function ResponsiveShell({
  section,
  children,
  workspaceId: workspaceIdProp,
  desktopOnly = false,
}: {
  section: ShellSection
  children: ReactNode
  workspaceId?: string
  /** A page the phone frame does not know (the account page) keeps the desktop frame. */
  desktopOnly?: boolean
}) {
  const params = useParams()
  const workspaceId = params.workspaceId ?? workspaceIdProp ?? ''
  const location = useLocation()
  const phone = useIsMobile() && !desktopOnly
  const slots = useSlotElements()
  const { workspace, space, notFound } = useActiveWorkspace(workspaceId)
  const { t } = useI18n()
  const area = NAV_AREAS.find((item) => item.id === activeArea(section, location.pathname))
  useDocumentTitle(workspaceId, workspace?.name ?? null, area ? t(area.label) : null)
  useUserSocket()
  usePushNavigation()

  const closeDetail = useRef<() => void>(() => {})
  const bindDetailClose = useCallback((close: () => void) => {
    closeDetail.current = close
  }, [])
  const ticketPane = usePaneWidth('ticket', { threadOpen: false, panel: null, onTooNarrow: () => closeDetail.current() })

  if (!workspaceId) return <NotFoundState escape />
  // SI-06/M53: removed from the Workspace (or it is gone): say so and keep what was being typed.
  if (notFound) return <WorkspaceUnavailable />

  const screen = resolveScreen(workspaceId, section, location.pathname, location.search)
  const phoneRoot = phone && screen.root && screen.area === 'home'

  return (
    <ShortcutHelpProvider>
      <RichTextEnvProvider workspaceId={workspaceId} space={space.data}>
        <FacesProvider workspaceId={workspaceId}>
          <CreateProvider workspaceId={workspaceId} space={space.data}>
            {/* The first Tab stop (X2-03): straight to the page's work, past the rail and the side list. Shown when focused. */}
            <a href="#main" className="skip-link" onClick={(event) => { event.preventDefault(); focusMainRegion() }}>{t('shell.skipToMain')}</a>
            {phone ? (
              <MobileShell section={section} workspaceId={workspaceId} slots={slots} />
            ) : (
              <WorkspaceShell section={section} workspaceId={workspaceId} slots={slots} ticketPane={ticketPane} />
            )}
            {!phone || showsPageOnPhone(screen) ? createPortal(
              <>
                {phoneRoot ? <HomeShortcuts workspaceId={workspaceId} /> : null}
                {phone && screen.vault ? <VaultScreen /> : children}
              </>,
              slots.page,
            ) : null}
            {createPortal(<DetailPanel ticketPane={phone ? undefined : ticketPane} bindClose={phone ? undefined : bindDetailClose} />, slots.detail)}
            <QuickJump workspaceId={workspaceId} />
          </CreateProvider>
        </FacesProvider>
      </RichTextEnvProvider>
    </ShortcutHelpProvider>
  )
}
