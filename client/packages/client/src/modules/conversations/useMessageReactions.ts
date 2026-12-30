import { useRef, useState } from 'react'
import type { Message } from '@penfii/contracts'
import { isNotFound, newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { reactionPressed, withToggledReaction } from './reactions'
import { useI18n } from '../../i18n/I18nProvider'
import { noAnswer } from '../../ui/lostAnswer'

/** Putting and taking back one's own reaction: shown at once, one request at a time. */
export function useMessageReactions(message: Message, currentUserId: string, row: { onMessage: (message: Message) => void; setError: (error: string | null) => void; writeError: (caught: unknown) => string; onNotFound: () => void }) {
  const { t } = useI18n()
  const { onMessage, setError, writeError, onNotFound } = row
  const [busyEmoji, setBusyEmoji] = useState<string | null>(null)
  // The message as it is when a refusal comes back, which may not be what it was when the reaction was sent.
  const latestMessage = useRef(message)
  latestMessage.current = message
  async function toggleReaction(emoji: string) {
    if (busyEmoji) return
    setBusyEmoji(emoji)
    onMessage(withToggledReaction(message, emoji, currentUserId))
    const mineReaction = message.reactions.some(
      (reaction) => reaction.emoji === emoji && reactionPressed(reaction, currentUserId),
    )
    try {
      const key = newIdempotencyKey()
      if (mineReaction) await api.deleteReaction(message.id, { emoji }, key)
      else await api.putReaction(message.id, { emoji }, key)
    } catch (caught) {
      const now = latestMessage.current
      // Only this reaction is taken back; what else reached the message meanwhile stays.
      if (now.reactions.some((reaction) => reaction.emoji === emoji && reactionPressed(reaction, currentUserId)) !== mineReaction) {
        onMessage(withToggledReaction(now, emoji, currentUserId))
      }
      if (isNotFound(caught)) onNotFound()
      else setError(noAnswer(caught) ? t('lost.done') : writeError(caught))
    } finally {
      setBusyEmoji(null)
    }
  }

  return { busyEmoji, toggleReaction }
}
