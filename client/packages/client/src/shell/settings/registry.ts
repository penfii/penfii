import type { ComponentType } from 'react'
import type { MessageKey } from '../../i18n/messages'

/** What a category may depend on: the person's role in this Workspace. */
export type SettingsContext = {
  workspaceId: string
  isManager: boolean
  /** The person runs at least one Project or channel (so the trash of Projects and channels is theirs to open). */
  managesSpaces?: boolean
}

/** What a category's component is given. `categoryId` lets one component serve several categories (the administration pages). */
export type SettingsPageProps = { workspaceId: string; categoryId: string }

/**
 * One entry of the settings: a row in the modal's category list (and in the phone's Settings list), and the page behind
 * the row. The list is the registry: every area adds its category with `registerSettingsCategory` and the modal, the phone
 * list and the old settings URLs all follow.
 */
export type SettingsCategory = {
  /** Stable name, unique across the app (`profile`, `admin-automation`). */
  id: string
  /** `mine` is shown to everyone; `workspace` only to a Workspace manager unless `visible` says otherwise. */
  group: 'mine' | 'workspace'
  label: MessageKey
  /** Path below `/w/:workspaceId/settings`; the URL that opens this category. `''` is the profile. */
  path: string
  /** Position within the group; lower first. Registration order breaks ties. */
  order?: number
  /** Extra visibility rule (the server still decides what the person may do); false hides the row and its URL opens the first category. */
  visible?: (context: SettingsContext) => boolean
  /** Rendered in the modal's content area (and as the full screen on a phone). Give this or `screen`. */
  component?: ComponentType<SettingsPageProps>
  /**
   * A category that needs a wide editing or list area is a screen of its own: choosing the row leaves the modal for this route.
   * The navigation carries `state.returnTo = { to, state }`, the settings URL and its state; the screen's Back/Done restores it with
   * `navigate(returnTo.to, { state: returnTo.state })`, which reopens the same category over the same work. Without `returnTo` the
   * screen returns to the workspace home.
   */
  screen?: (workspaceId: string) => string
}

const categories: SettingsCategory[] = []

/** Adds a category. A second registration with the same id replaces the first (hot reload, tests). */
export function registerSettingsCategory(category: SettingsCategory): void {
  const at = categories.findIndex((item) => item.id === category.id)
  if (at >= 0) categories[at] = category
  else categories.push(category)
}

function allowed(category: SettingsCategory, context: SettingsContext): boolean {
  if (category.visible) return category.visible(context)
  return category.group === 'mine' || context.isManager
}

/** The categories this person sees, by group (`mine` first) and `order`. */
export function settingsCategories(context: SettingsContext): SettingsCategory[] {
  const rank = (category: SettingsCategory) => (category.group === 'mine' ? 0 : 1)
  return categories
    .map((category, index) => ({ category, index }))
    .filter(({ category }) => allowed(category, context))
    .sort((a, b) => rank(a.category) - rank(b.category) || (a.category.order ?? 100) - (b.category.order ?? 100) || a.index - b.index)
    .map(({ category }) => category)
}

/** The category a settings URL (`/w/:id/settings/...`) names, or the first visible one (the profile) for an unknown or hidden path. */
export function categoryForPath(list: readonly SettingsCategory[], settingsPath: string): SettingsCategory | undefined {
  const normalized = settingsPath.replace(/\/+$/, '')
  return list.find((category) => category.path === normalized) ?? list[0]
}

/** `/w/:id/settings/account` → `{ workspaceId, path: '/account' }`; null for any other address. */
export function parseSettingsPath(pathname: string): { workspaceId: string; path: string } | null {
  const match = /^\/w\/([^/]+)\/settings((?:\/[^/]+)*)\/?$/.exec(pathname)
  return match ? { workspaceId: match[1] as string, path: match[2] ?? '' } : null
}
