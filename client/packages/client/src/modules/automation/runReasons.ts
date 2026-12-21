import type { MessageKey } from '../../i18n/messages'

/**
 * The sentence for a run's or a step's error code (PR-19). The server stores only the code; this names what went
 * wrong and what to check. A code without a sentence returns null and is shown as it is.
 */
export function reasonFor(code: string, actionKind?: string): { key: MessageKey; vars?: Record<string, string> } | null {
  const [head = '', detail = ''] = splitOnce(code)
  if (head === 'validation') return { key: actionKind === 'assign' ? 'automation.reason.validation.assign' : actionKind ? 'automation.reason.validation.step' : 'automation.reason.validation' }
  if (head === 'missing_variable') return { key: 'automation.reason.missing_variable', vars: { name: detail } }
  if (head === 'unsupported_context') return { key: 'automation.reason.unsupported_context', vars: { name: detail } }
  if (head === 'mapping_required') return { key: 'automation.reason.mapping_required' }
  if (head === 'action_not_available') return { key: 'automation.reason.action_not_available' }
  if (head.startsWith('transition_')) return { key: 'automation.reason.transition' }
  if (head.startsWith('invalid_')) {
    const field = FIELDS[head.slice('invalid_'.length)]
    return field ? { key: `automation.reason.invalid.${field}` as MessageKey } : { key: 'automation.reason.invalid' }
  }
  return SIMPLE.has(head) ? { key: `automation.reason.${head}` as MessageKey } : null
}

function splitOnce(code: string): [string, string] {
  const at = code.indexOf(':')
  return at < 0 ? [code, ''] : [code.slice(0, at), code.slice(at + 1)]
}

const FIELDS: Record<string, string> = {
  statusId: 'status', assigneeId: 'assignee', labelIds: 'labels', channelId: 'channel', recipientId: 'recipient', projectId: 'project',
  sprintId: 'sprint', otherTicketId: 'otherTicket', text: 'text', title: 'title', dueOn: 'dueOn', estimate: 'estimate',
  description: 'description', plannedStartAt: 'plannedStartAt', format: 'format',
}

const SIMPLE = new Set([
  'forbidden', 'not_found', 'target_not_in_scope', 'project_not_in_scope', 'channel_not_in_scope', 'disclosure_not_approved', 'mirror_not_found',
  'no_target_ticket', 'db_unavailable', 'internal', 'unfinished_subtasks', 'parent_archived', 'dependency_blocked', 'required_input_missing',
  'rule_inactive', 'approval_lost', 'target_archived', 'definition_invalid', 'target_hidden', 'audience_cannot_read', 'approver_cannot_read',
  'assignee_not_member', 'assignee_not_in_project', 'assignee_no_channel_access',
])
