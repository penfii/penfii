import { planValuesEn } from './planValuesMessages.en'
import { planningEn } from './planningMessages.en'
import { layoutEn } from './layoutMessages.en'
import { workflowEn } from './workflowMessages.en'
import { transitionEn } from './transitionMessages.en'
import { workflowEditorEn } from './workflowEditorMessages.en'
import { transferEn } from './transferMessages.en'
import type { workKo } from './messages'

export const workEn: Record<keyof typeof workKo, string> = {
  ...planningEn,
  ...planValuesEn,
  ...layoutEn,
  ...workflowEn,
  ...transitionEn,
  ...workflowEditorEn,
  ...transferEn,
  'work.board.hideSubtasks': 'Hide subtasks',
  'work.board.moveHint': 'Select a card and press Alt+←/→ to move it between states.',

  'work.create.title': 'Create ticket',
  'work.create.pickProject': 'Choose the Project for the Ticket',
  'work.create.pickProjectNone': 'There is no Project you can create a Ticket in.',
  'work.create.pickProjectNext': 'Continue',
  'work.create.pickProjectViewOnly': 'You can only view your Projects: creating a Ticket needs the Editor role in the Project.',
  'work.create.viewOnlyProject': '{name} (view only)',
  'work.create.announced': 'A work Ticket was created from this conversation.',
  'work.create.announcementFailed': 'The Ticket was created. The notice could not be posted to the thread.',
  'work.create.retryAnnouncement': 'Retry thread notice',
  'work.create.announcementSent': 'Notice posted to the thread.',
  'work.create.announceFailed': 'The Ticket was created, but the conversation could not be told.',
  'work.create.resize': 'Resize the create ticket panel',
  'work.create.created': 'Created {key}',
  'work.create.noThreadNotice': 'Created {key}. You are not in this channel, so its thread was not told; join the channel to post there.',
  'work.create.open': 'Open',
  'work.create.openWork': 'Open ticket',
  'work.prefix.label': 'Ticket key prefix',
  'work.prefix.help': 'Suggested from the project name. It cannot be changed after the project is created.',
  'work.prefix.ok': 'Available.',
  'work.prefix.taken': 'Another project already uses it. Case is ignored.',
  'work.prefix.invalid': '2-10 letters or digits, starting with a letter.',
  'work.prefix.manual': 'Cannot suggest one from this name. Type 2 to 10 letters or digits, starting with a letter (e.g. MSG).',
  'work.prefix.preview': 'First ticket key: {key}',
  'work.panel.close': 'Close',
  'work.panel.loading': 'Loading ticket',
  'work.panel.saving': 'Saving',
  'work.due.none': 'No due date',
  'work.labels.none': 'No labels',
  'work.labels.edit': 'Choose labels',
  'work.description.placeholder': 'Add a description',
  'work.children.placeholder.EPIC': 'A task in this epic',
  'work.children.placeholder.TASK': 'A subtask of this task',
  'work.children.createError': 'Could not create it. Your title is still here.',
  'work.wip.settings': 'Settings for column {name}',
}
