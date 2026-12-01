import type { Message, MessageLocation } from '@penfii/contracts'
import { isNotFound } from '@penfii/api-client'
import { api } from '../../api'

export function presentMessage(message: Message): Message {
  if (!message.deleted || message.body == null) return message
  return { ...message, body: null }
}

export function sortBySeq(messages: readonly Message[]): Message[] {
  return [...messages].sort((left, right) => left.streamSeq - right.streamSeq)
}

export function dedupeMessages(messages: readonly Message[]): Message[] {
  const map = new Map<string, Message>()
  for (const message of messages) map.set(message.id, presentMessage(message))
  return sortBySeq([...map.values()])
}

export function mergeMessages(current: readonly Message[], incoming: readonly Message[]): Message[] {
  return dedupeMessages([...current, ...incoming])
}

export async function loadThreadPages(rootId: string): Promise<{ generation: number | null; messages: Message[] }> {
  const all: Message[] = []
  let afterSeq: number | undefined
  let generation: number | null = null
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    const page = await api.listThread(rootId, { afterSeq, limit: 50 })
    if (page.generation != null) generation = page.generation
    const messages = page.messages.map(presentMessage)
    all.push(...messages)
    const last = messages[messages.length - 1]
    if (!last || messages.length < 50) break
    afterSeq = last.streamSeq
  }
  return { generation, messages: dedupeMessages(all) }
}

const WINDOW = 50

export type TimelineWindow = {
  messages: Message[]
  hasOlder: boolean
  hasNewer: boolean
  /** The root-level message the window is built around: the located message, or the root of its thread. */
  anchorId: string
}

/** The root timeline around a located message: the page up to and including it and the page right after it. */
export async function loadTimelineAround(conversationId: string, location: MessageLocation): Promise<TimelineWindow> {
  const seq = location.rootStreamSeq
  const [older, newer] = await Promise.all([
    api.listMessages(conversationId, { beforeSeq: seq + 1, limit: WINDOW }),
    api.listMessages(conversationId, { afterSeq: seq, limit: WINDOW }),
  ])
  return {
    messages: dedupeMessages([...older, ...newer]),
    hasOlder: older.length >= WINDOW,
    hasNewer: newer.length >= WINDOW,
    anchorId: location.threadRootId ?? location.messageId,
  }
}

export type OpenedTimeline = {
  messages: Message[]
  hasOlder: boolean
  hasNewer: boolean
  anchorId: string | null
  /** A message was aimed at and cannot be opened (gone, never there, or not readable): the newest page is shown instead. */
  missing: boolean
}

/** The first view of a conversation: around the aimed-at message when there is one, the newest page otherwise. */
export async function openTimeline(conversationId: string, targetId: string | null): Promise<OpenedTimeline> {
  if (targetId) {
    let location: MessageLocation | null = null
    try {
      location = await api.locateMessage(conversationId, targetId)
    } catch (caught) {
      if (!isNotFound(caught)) throw caught
    }
    if (location) return { ...(await loadTimelineAround(conversationId, location)), missing: false }
  }
  const page = await api.listMessages(conversationId, { limit: WINDOW })
  return { messages: dedupeMessages(page), hasOlder: page.length >= WINDOW, hasNewer: false, anchorId: null, missing: targetId != null }
}

export type ThreadWindow = {
  generation: number | null
  messages: Message[]
  /** Replies between the root and the first loaded reply are not loaded yet. */
  hasOlder: boolean
  hasNewer: boolean
}

/** A thread around one of its replies: its root, the replies up to and including the reply, and the page after it. */
export async function loadThreadAround(rootId: string, streamSeq: number): Promise<ThreadWindow> {
  const [head, older, newer] = await Promise.all([
    api.listThread(rootId, { limit: 1 }),
    api.listThread(rootId, { beforeSeq: streamSeq + 1, limit: WINDOW }),
    api.listThread(rootId, { afterSeq: streamSeq, limit: WINDOW }),
  ])
  const window = dedupeMessages([...older.messages, ...newer.messages])
  return {
    generation: newer.generation ?? older.generation ?? head.generation,
    messages: dedupeMessages([...head.messages, ...window]),
    hasOlder: !window.some((message) => message.id === rootId),
    hasNewer: newer.messages.length >= WINDOW,
  }
}

export type OpenedThread = ThreadWindow & {
  /** The reply the thread was opened at, when the aimed-at message is one of its replies. */
  targetId: string | null
}

/** The first view of a thread: around the aimed-at reply when it is one of this thread's, from the root otherwise. */
export async function openThread(conversationId: string, rootId: string, targetId: string | null): Promise<OpenedThread> {
  if (targetId && targetId !== rootId) {
    let location: MessageLocation | null = null
    try {
      location = await api.locateMessage(conversationId, targetId)
    } catch (caught) {
      // The conversation says why the message cannot be opened; the thread opens as usual.
      if (!isNotFound(caught)) throw caught
    }
    if (location?.threadRootId === rootId) return { ...(await loadThreadAround(rootId, location.streamSeq)), targetId }
  }
  const page = await loadThreadPages(rootId)
  return { ...page, hasOlder: false, hasNewer: false, targetId: null }
}

/** One more page of a thread window, toward older (`before`) or newer (`after`) replies. */
export async function loadThreadPage(
  rootId: string,
  direction: 'before' | 'after',
  seq: number,
): Promise<{ messages: Message[]; more: boolean }> {
  const page = await api.listThread(rootId, direction === 'before' ? { beforeSeq: seq, limit: WINDOW } : { afterSeq: seq, limit: WINDOW })
  const messages = page.messages.map(presentMessage)
  const more = direction === 'before'
    ? messages.length >= WINDOW && !messages.some((message) => message.id === rootId)
    : messages.length >= WINDOW
  return { messages, more }
}

/**
 * Re-reads the loaded part of a thread window (edits, deletions, reactions), and with `toLatest` also the replies after
 * it. Bounded by what is loaded: the window only grows as far as the reader pages.
 */
export async function refreshThreadWindow(rootId: string, loaded: readonly Message[], toLatest: boolean): Promise<Message[]> {
  const replies = loaded.filter((message) => message.id !== rootId)
  const first = replies[0]
  const last = replies[replies.length - 1]
  if (!first || !last) return (await loadThreadPages(rootId)).messages
  const out: Message[] = []
  let afterSeq = first.streamSeq - 1
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const page = await api.listThread(rootId, { afterSeq, limit: 100 })
    out.push(...page.messages)
    const tail = page.messages[page.messages.length - 1]
    if (!tail || page.messages.length < 100) break
    if (!toLatest && tail.streamSeq >= last.streamSeq) break
    afterSeq = tail.streamSeq
  }
  const kept = toLatest ? out : out.filter((message) => message.streamSeq <= last.streamSeq)
  return dedupeMessages(kept)
}
