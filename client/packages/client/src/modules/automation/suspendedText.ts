import type { AutomationRuleSummary } from '@penfii/contracts'
import type { MessageKey } from '../../i18n/messages'

type T = (key: MessageKey, vars?: Record<string, string>) => string

/**
 * Why a stopped rule stopped (PFI-178). A rule that a closed channel stopped names it when the server told this viewer its
 * name; otherwise the reason is the same without it. Never a lost approval: the approver kept the authority.
 */
export function suspendedText(rule: Pick<AutomationRuleSummary, 'suspendedReason' | 'suspendedTarget'>, t: T): string {
  const reason = rule.suspendedReason ?? 'APPROVAL_LOST'
  if (reason === 'TARGET_ARCHIVED' && rule.suspendedTarget?.name) return t('automation.suspended.TARGET_ARCHIVED.named', { name: rule.suspendedTarget.name })
  return t(`automation.suspended.${reason}` as MessageKey)
}

/** What to do about it, for the reasons that have a next step of their own. */
export function suspendedNext(rule: Pick<AutomationRuleSummary, 'suspendedReason'>, t: T): string | null {
  return rule.suspendedReason === 'TARGET_ARCHIVED' ? t('automation.suspended.TARGET_ARCHIVED.next') : null
}
