import type { RevisionSummary } from '@penfii/contracts'
import type { useI18n } from '../../i18n/I18nProvider'
import { fieldLabelKey } from './ChangeLine'
import { sortFields } from './ticketModel'

type Translate = ReturnType<typeof useI18n>['t']

/** What one saved revision did, in a line: it was made, put back from another, or changed these fields. */
export function revisionSummary(revision: RevisionSummary, t: Translate): string {
  if (revision.revisionNo === 1) return t('work.history.created')
  if (revision.restoreSourceRevisionNo !== null) return t('work.history.restoredFrom', { revision: String(revision.restoreSourceRevisionNo) })
  return sortFields(revision.changedFields).map((field) => t(fieldLabelKey(field))).join(', ')
}

/** The server's reasons for not putting a field back, each with its own sentence. */
const REASONS = ['assignee_unavailable', 'label_unavailable', 'type_unavailable', 'invalid_value', 'field_not_restorable_after_move', 'estimate_unit_changed'] as const

/** Why a field cannot be put back; a reason this build does not know is said as "not now". */
export function restoreReason(reason: string | null, t: Translate): string {
  const known = REASONS.find((item) => item === reason)
  return t(known ? `work.restore.reason.${known}` : 'work.restore.reason.unknown')
}
