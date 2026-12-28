import { lazy, type ComponentType } from 'react'
import { ADMIN_SECTIONS, adminSectionLabel, adminSectionPath } from '../../modules/admin/adminSections'
import { withTexts } from '../../i18n/withTexts'
import { registerSettingsCategory, type SettingsPageProps } from './registry'
import './externalCategories'

/** A named export of a page module as a lazily loaded component, so the settings list does not pull every settings page into the shell. */
function lazyPage<M>(load: () => Promise<M>, name: keyof M) {
  const withPages = withTexts(load, name)
  return lazy(async () => ({ default: (await withPages())[name] as ComponentType<SettingsPageProps> }))
}

const ProfileCategory = lazyPage(() => import('./categories'), 'ProfileCategory')
const AccountCategory = lazyPage(() => import('./categories'), 'AccountCategory')
const NotificationsCategory = lazyPage(() => import('./categories'), 'NotificationsCategory')
const RecentCategory = lazyPage(() => import('./categories'), 'RecentCategory')
const AppearanceCategory = lazyPage(() => import('./categories'), 'AppearanceCategory')
const AppsCategory = lazyPage(() => import('./categories'), 'AppsCategory')
const AdminCategory = lazyPage(() => import('./categories'), 'AdminCategory')
const SpaceTrashCategory = lazyPage(() => import('./categories'), 'SpaceTrashCategory')

registerSettingsCategory({ id: 'profile', group: 'mine', label: 'settings.profile', path: '', order: 10, component: ProfileCategory })
registerSettingsCategory({ id: 'account', group: 'mine', label: 'settings.account', path: '/account', order: 20, component: AccountCategory })
registerSettingsCategory({ id: 'notifications', group: 'mine', label: 'settings.notifications', path: '/notifications', order: 30, component: NotificationsCategory })
registerSettingsCategory({ id: 'recent', group: 'mine', label: 'settings.recent', path: '/recent', order: 35, component: RecentCategory })
registerSettingsCategory({ id: 'appearance', group: 'mine', label: 'settings.appearance', path: '/appearance', order: 40, component: AppearanceCategory })
registerSettingsCategory({ id: 'apps', group: 'mine', label: 'settings.apps', path: '/apps', order: 50, component: AppsCategory })
ADMIN_SECTIONS.forEach((section, index) => {
  registerSettingsCategory({ id: `admin-${section}`, group: 'workspace', label: adminSectionLabel(section), path: adminSectionPath(section), order: 10 + index * 10, component: AdminCategory })
})
// Projects and channels in the trash (PFI-156): after Recovery, for everyone who runs a Workspace, a Project or a channel (the server lists what each may restore).
registerSettingsCategory({ id: 'space-trash', group: 'workspace', label: 'life.trash.title', path: '/space-trash', order: 55, visible: (context) => context.isManager || context.managesSpaces === true, component: SpaceTrashCategory })
