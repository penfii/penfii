import type { MessageKey } from '../i18n/messages'
import './settings/builtins'
import { settingsCategories } from './settings/registry'

/** The Settings entries of the product, read by the desktop settings column and the phone's settings root. They are the settings registry (`settings/registry.ts`). */
export type SettingsEntry = {
  id: string
  /** Path below `/w/:workspaceId/settings`. */
  path: string
  label: MessageKey
  /** Lit only on exactly this path, not on the pages below it. */
  end: true
  /** A category that is a screen of its own: where the entry goes instead of the settings path. */
  screen?: string
}
export type SettingsGroup = { id: 'mine' | 'workspace'; heading: MessageKey; entries: readonly SettingsEntry[] }

export function settingsGroups(isManager: boolean, workspaceId: string, managesSpaces = false): SettingsGroup[] {
  const entries = settingsCategories({ workspaceId, isManager, managesSpaces })
  const group = (id: SettingsGroup['id'], heading: MessageKey): SettingsGroup => ({
    id,
    heading,
    entries: entries.filter((category) => category.group === id).map((category) => ({ id: category.id, path: category.path, label: category.label, end: true, screen: category.screen?.(workspaceId) })),
  })
  return [group('mine', 'settings.group.mine'), group('workspace', 'settings.group.workspace')].filter((item) => item.entries.length > 0)
}
