import type { Message } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { REACTION_EMOJI, reactionCount, reactionPressed } from './reactions'

/** The choice of reactions, of the bar's picker and of the phone's sheet. */
export function ReactionBar({ message, currentUserId, busyEmoji, onToggle, after }: {
  message: Message
  currentUserId: string
  busyEmoji: string | null
  onToggle: (emoji: string) => void
  /** In the phone's sheet a reaction is a one-step choice: it is sent and the sheet closes. */
  after?: (byKeyboard: boolean) => void
}) {
  const { t } = useI18n()
  return (
  <div className="reaction-bar" aria-label={t('reactions.toggle')}>
    {REACTION_EMOJI.map((emoji) => {
      const reaction = (message.reactions ?? []).find((item) => item.emoji === emoji)
      const pressed = reactionPressed(reaction, currentUserId)
      return (
        <button
          key={emoji}
          type="button"
          aria-pressed={pressed}
          aria-label={`${t('reactions.toggle')} ${emoji}`}
          disabled={busyEmoji === emoji}
          onClick={(event) => { onToggle(emoji); after?.(event.detail === 0) }}
        >
          {emoji}
        </button>
      )
    })}
  </div>
  )
}

/** The reactions a message has, each with its count. */
export function ReactionPills({ message, currentUserId, readOnly, onToggle }: { message: Message; currentUserId: string; readOnly: boolean; onToggle: (emoji: string) => void }) {
  if (!(message.reactions ?? []).some((reaction) => reactionCount(reaction) > 0)) return null
  return (
        <div className="reaction-pills">
          {(message.reactions ?? []).filter((reaction) => reactionCount(reaction) > 0).map((reaction) => (
            <button
              key={reaction.emoji}
              type="button"
              aria-pressed={reactionPressed(reaction, currentUserId)}
              disabled={readOnly}
              onClick={() => onToggle(reaction.emoji)}
            >
              {reaction.emoji} {reactionCount(reaction)}
            </button>
          ))}
        </div>
  )
}
