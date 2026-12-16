import { registerSettingsCategory } from '../../shell/settings/registry'

/** Workspace Automation: a wide list and editor, so it is a screen of its own; Back from it reopens Settings where it was. */
registerSettingsCategory({
  id: 'admin-automation',
  group: 'workspace',
  label: 'settings.automation',
  path: '/admin/automation',
  order: 80,
  screen: (workspaceId) => `/w/${workspaceId}/automation`,
})
