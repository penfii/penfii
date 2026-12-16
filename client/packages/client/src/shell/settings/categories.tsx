import { useQuery } from '@tanstack/react-query'
import { WorkspaceAdmin } from '../../modules/admin/WorkspaceAdmin'
import { parseAdminSection } from '../../modules/admin/adminSections'
import { NotificationSettings } from '../../modules/attention/NotificationSettings'
import { ConnectedApps } from '../../modules/identity'
import { AccountScreen, AppearanceSettings } from '../../pages/AccountPage'
import { ProfileSettings } from '../../pages/ProfileSettings'
import { queries } from '../../queries'
import { CreateProvider } from '../create'
import type { SettingsPageProps } from './registry'

// The built-in settings pages, as the settings modal shows them. Each is the page the settings URL has always shown.

export function ProfileCategory({ workspaceId }: SettingsPageProps) {
  return <ProfileSettings workspaceId={workspaceId} />
}

export function AccountCategory() {
  return <AccountScreen />
}

export function NotificationsCategory() {
  return <div className="page-scroll settings-page"><NotificationSettings /></div>
}

export function AppearanceCategory() {
  return <AppearanceSettings />
}

export function AppsCategory() {
  return <div className="page-scroll settings-page"><ConnectedApps /></div>
}

export function AdminCategory({ workspaceId, categoryId }: SettingsPageProps) {
  const { data: space } = useQuery(queries.space(workspaceId))
  return (
    <CreateProvider workspaceId={workspaceId} space={space}>
      <div className="page-scroll">
        <WorkspaceAdmin workspaceId={workspaceId} section={parseAdminSection(categoryId.replace(/^admin-/, ''))} embedded />
      </div>
    </CreateProvider>
  )
}
