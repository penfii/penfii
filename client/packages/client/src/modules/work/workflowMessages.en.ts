import type { workflowKo } from './workflowMessages'

export const workflowEn: Record<keyof typeof workflowKo, string> = {
  'workflow.readOnly': 'Project admins add and change states. You can only read the list here.',
  'workflow.delete.transitions': '{count} transition(s) that start or end in it are deleted too.',
  'workflow.error.forbidden': 'Only a project admin can change this.',
  'workflow.error.inUse': 'This state has {count} ticket(s). Move them to another state first, then delete it.',
}
