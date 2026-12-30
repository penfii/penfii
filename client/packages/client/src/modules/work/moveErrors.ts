import type { MessageKey } from '../../i18n/messages'
import { errorCode, errorDetails } from './ticketModel'
import { noAnswer } from '../../ui/lostAnswer'

/** The message key that explains why a State change or a move was refused. */
export function moveErrorKey(cause: unknown): MessageKey {
  const code = errorCode(cause)
  if (code === 'version_conflict') return 'work.move.conflict'
  if (code === 'unfinished_subtasks') return 'work.move.unfinished'
  if (code === 'dependency_blocked') {
    // A canceled predecessor can never finish; say so, because the way out is different.
    return Number(errorDetails(cause).canceledBlockers ?? 0) > 0 ? 'work.move.blockedCanceled' : 'work.move.blocked'
  }
  if (code === 'parent_archived') return 'work.move.parentArchived'
  if (code === 'stale_anchor') return 'work.move.staleAnchor'
  if (code === 'forbidden') return 'work.move.notAllowed'
  if (code === 'transition_not_allowed') return 'work.move.transitionNotAllowed'
  if (code === 'transition_forbidden') return 'work.move.transitionForbidden'
  if (code === 'transition_selection_invalid') return 'work.move.transitionInvalid'
  if (code === 'transition_validation_failed') return 'work.move.transitionValidation'
  if (code === 'transition_input_required') return 'work.move.transitionInput'
  if (code === 'transition_selection_required') return 'work.move.transitionChoose'
  return noAnswer(cause) ? 'lost.done' : 'work.move.error'
}
