import { lazy, type ComponentType } from 'react'
import { ADMIN_SECTIONS, adminSectionLabel, adminSectionPath } from '../../modules/admin/adminSections'
import { registerSettingsCategory, type SettingsPageProps } from './registry'
import './externalCategories'

/** A named export of a page module as a lazily loaded component, so the settings list does not pull every settings page into the shell. */
function lazyPage<M>(load: () => Promise<M>, name: keyof M) {
  return lazy(async () => ({ default: (await load())[name] as ComponentType<SettingsPageProps> }))
}

const ProfileCategory = lazyPage(() => import('./categories'), 'ProfileCategory')
const AccountCategory = lazyPage(() => import('./categories'), 'AccountCategory')
const NotificationsCategory = lazyPage(() => import('./categories'), 'NotificationsCategory')
const AppearanceCategory = lazyPage(() => import('./categories'), 'AppearanceCategory')
const AppsCategory = lazyPage(() => import('./categories'), 'AppsCategory')
const AdminCategory = lazyPage(() => import('./categories'), 'AdminCategory')

registerSettingsCategory({ id: 'profile', group: 'mine', label: 'settings.profile', path: '', order: 10, component: ProfileCategory })
registerSettingsCategory({ id: 'account', group: 'mine', label: 'settings.account', path: '/account', order: 20, component: AccountCategory })
registerSettingsCategory({ id: 'notifications', group: 'mine', label: 'settings.notifications', path: '/notifications', order: 30, component: NotificationsCategory })
registerSettingsCategory({ id: 'appearance', group: 'mine', label: 'settings.appearance', path: '/appearance', order: 40, component: AppearanceCategory })
registerSettingsCategory({ id: 'apps', group: 'mine', label: 'settings.apps', path: '/apps', order: 50, component: AppsCategory })
ADMIN_SECTIONS.forEach((section, index) => {
  registerSettingsCategory({ id: `admin-${section}`, group: 'workspace', label: adminSectionLabel(section), path: adminSectionPath(section), order: 10 + index * 10, component: AdminCategory })
})
