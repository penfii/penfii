import type { lifecycleKo } from './lifecycleMessages'

export const lifecycleEn: Record<keyof typeof lifecycleKo, string> = {
  'life.same.archived': 'It is already in that state. This is the current state.',
  'life.changed.state': 'The state changed after you opened the confirmation, so nothing was done. This is the current state.',
  'life.badge.archived': 'Archived',
  'life.refused.project': 'The Project is archived, so this was not saved. It can be saved again once the Project is unarchived.',
  'life.refused.projectTrashed': 'The Project is in the trash, so this was not saved. Restore it from the trash to change it.',
  'life.refused.channel': 'The channel is archived, so this was not saved. It can be saved again once the channel is unarchived.',
  'life.refused.channelTrashed': 'The channel is in the trash, so this was not saved. Restore it from the trash to use it.',
  'life.refused.readOnly': 'The channel is read-only, so this was not saved.',
  'life.sidebar.archivedChannels': 'Archived channels',
  'life.trash.title': 'Archive and trash',
}
