import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router'

/** What the settings URL carries when it was opened over the work: where that work is, so closing returns to it. */
export type SettingsRouteState = { settingsBackground?: { pathname: string; search: string; hash: string } }

export function settingsBackgroundOf(state: unknown): SettingsRouteState['settingsBackground'] {
  const background = (state as SettingsRouteState | null)?.settingsBackground
  return background && typeof background.pathname === 'string' ? background : undefined
}

/**
 * Opens a settings category over the current screen. `path` is below `/settings` (`''` the profile, `/account`, `/admin/members`).
 * The screen stays mounted behind the modal; closing it (Esc, the close button, browser Back) lands on that screen again.
 */
export function useOpenSettings(workspaceId: string): (path?: string) => void {
  const navigate = useNavigate()
  const location = useLocation()
  return useCallback((path = '') => {
    const background = { pathname: location.pathname, search: location.search, hash: location.hash }
    void navigate(`/w/${workspaceId}/settings${path}`, { state: { settingsBackground: background } satisfies SettingsRouteState })
  }, [navigate, location.pathname, location.search, location.hash, workspaceId])
}
