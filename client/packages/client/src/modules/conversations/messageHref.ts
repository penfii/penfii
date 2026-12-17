/**
 * Links to one message. A conversation (`/c/:id`) or thread (`/c/:id/t/:root`) address keeps working as before; the
 * optional `message` parameter names the message to open in place, so a link from Search, Later, the Inbox or a Ticket
 * lands on that message even when it is far back in the history.
 */
export const TARGET_MESSAGE_PARAM = 'message'

export type MessageTarget = {
  conversationId: string
  /** The message to open. Without it the link opens the conversation (or thread) as before. */
  messageId?: string | null
  /** The thread root, when the message is a reply (or when the thread itself is meant). */
  threadRootId?: string | null
}

export function messageHref(workspaceId: string, target: MessageTarget): string {
  const base = `/w/${workspaceId}/c/${target.conversationId}`
  const path = target.threadRootId ? `${base}/t/${target.threadRootId}` : base
  return target.messageId ? `${path}?${TARGET_MESSAGE_PARAM}=${encodeURIComponent(target.messageId)}` : path
}

/** The message a conversation address aims at, if any. */
export function targetMessageOf(search: string | URLSearchParams): string | null {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search
  const value = params.get(TARGET_MESSAGE_PARAM)
  return value && /^[0-9a-f-]{36}$/i.test(value) ? value : null
}

/** The same address without the aimed-at message (going back to the latest). */
export function withoutTargetMessage(search: string): string {
  const params = new URLSearchParams(search)
  params.delete(TARGET_MESSAGE_PARAM)
  const rest = params.toString()
  return rest ? `?${rest}` : ''
}

/** Router state of a link that opens a thread to write in it ("Reply in thread"): the reply box takes the focus. */
export const REPLY_FOCUS_STATE = 'replyFocus'
