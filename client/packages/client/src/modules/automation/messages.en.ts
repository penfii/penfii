import type { automationKo } from './messages'

export const automationEn: Record<keyof typeof automationKo, string> = {
  'settings.automation': 'Automation',
  'automation.title': 'Automation',
  'automation.cancel': 'Cancel',
  'automation.card.lead': 'Create and manage this project\'s automation rules.',
  'automation.card.count': '{total} rule(s) · {active} active',
  'automation.card.open': 'Open automation rules',
  'automation.run.lead': 'Runs "{name}" now. It runs within what the rule\'s approver may do, and the result is kept in the rule\'s history.',
  'automation.run.start': 'Run',
  'automation.run.close': 'Close',
  'automation.run.accepted': 'The run was accepted and will be processed shortly.',
  'automation.run.history': 'See the run history',
  'automation.run.failed': 'It could not be started. Check your access and the values.',
  'automation.card.manual': 'Rules you can run now',
}
