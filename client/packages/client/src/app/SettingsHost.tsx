import { useEffect, useMemo, type ReactNode } from 'react'
import { UNSAFE_LocationContext as LocationContext, useLocation, useNavigationType, type Location } from 'react-router'
import { useIsMobile } from '../design/useIsMobile'
import { parseSettingsPath } from '../shell/settings/registry'
import { settingsBackgroundOf } from '../shell/settings/useOpenSettings'

/**
 * Draws the app, and the settings modal over it when the address is a settings address on a window wider than a phone.
 * The app is drawn from the location the settings were opened from (or the workspace home, for an address entered directly),
 * so that screen stays mounted with its drafts, selection and scroll; the modal reads the real address. The provider is always
 * present (a `<Routes location>` would wrap its output only while the modal is open and remount the screen), and it passes on
 * the real navigation type, which the phone's history handling reads.
 */
export function SettingsHost({
  children,
  renderModal,
  preloadModal,
}: {
  children: ReactNode
  renderModal: (workspaceId: string) => ReactNode
  /**
   * Loads what the modal and the screen behind it need. A phone on a settings address shows the settings as a page, so
   * none of that is loaded yet; when the window widens past the phone size, the modal would wait for it, and the app would
   * blank until it arrives. Loading it while the phone shows the settings page makes that switch immediate.
   */
  preloadModal?: () => void
}) {
  const location = useLocation()
  const navigationType = useNavigationType()
  const phone = useIsMobile()
  const onPhoneSettings = phone && parseSettingsPath(location.pathname) !== null
  useEffect(() => {
    if (onPhoneSettings) preloadModal?.()
  }, [onPhoneSettings, preloadModal])
  const settings = phone ? null : parseSettingsPath(location.pathname)
  const behind = settings ? (settingsBackgroundOf(location.state) ?? { pathname: `/w/${settings.workspaceId}`, search: '', hash: '' }) : undefined
  const [backPath, backSearch, backHash] = [behind?.pathname, behind?.search, behind?.hash]
  const shown: Location = useMemo(
    () => (backPath === undefined ? location : { pathname: backPath, search: backSearch ?? '', hash: backHash ?? '', state: null, key: 'settings-behind' }),
    [location, backPath, backSearch, backHash],
  )
  const value = useMemo(() => ({ location: shown, navigationType }), [shown, navigationType])
  return (
    <>
      <LocationContext.Provider value={value}>{children}</LocationContext.Provider>
      {settings ? renderModal(settings.workspaceId) : null}
    </>
  )
}
