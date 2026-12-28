import { useRef, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { newIdempotencyKey } from '@penfii/api-client'
import { api } from '../../api'
import { isApiError } from '@penfii/api-client'
import type { Message } from '@penfii/contracts'
import { isOfflineRefusal } from '../../app/offlineWrites'
import { type KeptUpload, forgetSentUploads, keptTray, markSwept, onHeldUploadRemoval, onTrayChanged, restoreTray } from '../files/useFileUploads'
import { betweenSessions, KEPT_SENDS_PREFIX } from '../../app/userBoundary'
import { onSessionMemoryCleared } from '../../app/sessionMemory'
import { runTrackedSend } from './sendState'

export type OutboundAttempt = {
  phase: 'sending' | 'failed'
  /** The Markdown being sent, kept for a retry. */
  text: string
  idempotencyKey: string
  /** The send was refused because the app is offline: nothing reached the server (C-5b). */
  offline?: boolean
  /** What the send failed with, so that the row can say why when the server could not answer. */
  cause?: unknown
  /** When it was first tried under this key: after the server's retention of keys, a second send is a second message. */
  since?: number
  /** How many of its files the server no longer has; they have left the message. */
  swept?: number
}

/** What goes with the text: kept so that "Send again" sends the same message. */
export type OutboundExtras = { fileIds: string[]; replyToId: string | null }

/** `keys`: the key of each message tried since the last one that got through, by what it says. */
type Outbound = OutboundExtras & {
  attempt: OutboundAttempt
  keys: ReadonlyMap<string, string>
  /** A message has one of its files: the conversation is being read for which, or it could not say. */
  arrived?: 'reading' | 'unseen'
  /** It was brought back from the tab's storage: the box is not filled with its text a second time. */
  restored?: true
}

/**
 * The send in progress or failed of each place a message can be written to. It lives outside the screen: the screen is
 * reused when the person goes to another conversation or thread, and what was written for one must never be offered,
 * or posted, in another. In memory only, and dropped when the session ends.
 */
const outbox = new Map<string, Outbound>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
/** After a change to the outbox: written, then told. */
const changed = () => {
  keep()
  emit()
}
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
/** Text typed for a place by a screen that gave way to it (a new direct message that now has its conversation). */
const handed = new Map<string, string>()
// How many sessions have ended: what a send started in one of them would hand over afterwards is dropped.
let ended = 0

/** `handOver` for a send under way: nothing once the session it was typed in has ended. */
export function handOverThisSession(): (target: string, text: string) => void {
  const session = ended
  return (target, text) => {
    if (session === ended) handOver(target, text)
  }
}

/** What the box holds beyond the text that was sent from it: what was typed on stays, without the sent part. */
export function typedOn(box: string, sent: string): string {
  return box === sent ? '' : box.startsWith(sent) ? box.slice(sent.length) : box
}
// A failed or unanswered send is the person's typed text: kept for this tab, under their own key, past a reload and a
// session that ends by itself. A sign-out removes it with every `penfii.*` key, and another person's sign-in does too.
/** Whose kept sends are in memory: only theirs are written back. */
const loaded = new Set<string>()
type Kept = OutboundExtras & { target: string; text: string; idempotencyKey: string; keys: Array<[string, string]>; since?: number; tray?: KeptUpload[] }

function hydrate(userId: string): void {
  // The screens are still there while a session ends: they must not read the sends back for whoever comes next.
  if (!userId || loaded.has(userId) || betweenSessions()) return
  loaded.add(userId)
  try {
    const kept = JSON.parse(sessionStorage.getItem(KEPT_SENDS_PREFIX + userId) ?? '[]') as Kept[]
    for (const { target, text, idempotencyKey, keys, fileIds, replyToId, since, tray } of kept) {
      if (outbox.has(target) || !target.startsWith(`${userId}/`) || typeof text !== 'string' || !idempotencyKey) continue
      // An answer that was not there yet will not come: it is a failed send, under the key it went with. It may have
      // arrived, so the same text goes with the same files and key (`sameAsArrived`).
      outbox.set(target, {
        fileIds, replyToId, keys: new Map(keys), arrived: 'unseen', restored: true,
        attempt: { phase: 'failed', text, idempotencyKey, since, offline: false },
      })
      // Its files are cards of the box again, as after a live failure.
      restoreTray(target, tray ?? [])
      void findSwept(target, fileIds)
    }
  } catch {
    // Without storage, or with something else in it, there is nothing to bring back.
  }
}

/** Writes what is in memory, after every change to it but the clearing at the end of a session. */
function keep(): void {
  for (const userId of loaded) {
    const mine: Kept[] = [...outbox].filter(([target]) => target.startsWith(`${userId}/`)).map(([target, { fileIds, replyToId, keys, attempt }]) => (
      { target, fileIds, replyToId, keys: [...keys], text: attempt.text, idempotencyKey: attempt.idempotencyKey, since: attempt.since, tray: keptTray(target) }
    ))
    try {
      if (mine.length > 0) sessionStorage.setItem(KEPT_SENDS_PREFIX + userId, JSON.stringify(mine))
      else sessionStorage.removeItem(KEPT_SENDS_PREFIX + userId)
    } catch {
      // A full or refused storage: the sends stay in memory. An older list must not stay behind: it can hold one sent since.
      try {
        sessionStorage.removeItem(KEPT_SENDS_PREFIX + userId)
      } catch {
        // Nothing can be kept or removed.
      }
    }
  }
}

onTrayChanged((place) => {
  if (outbox.has(place)) keep()
})

/** Files the server no longer has, heard of while their row was being sent: applied if that send fails. */
const sweptWhileSending = new Map<string, readonly string[]>()

function applySwept(target: string, gone: readonly string[]): void {
  const now = outbox.get(target)
  if (!now || gone.length === 0) return
  // A row that is under way is left alone.
  if (now.attempt.phase === 'sending') return void sweptWhileSending.set(target, gone)
  const held = now.fileIds.filter((id) => gone.includes(id))
  if (held.length === 0) return
  outbox.set(target, { ...now, fileIds: now.fileIds.filter((id) => !held.includes(id)), attempt: { ...now.attempt, swept: (now.attempt.swept ?? 0) + held.length } })
  markSwept(held)
  changed()
}

/** A file never attached is removed by the server after a day. One it no longer has leaves the send, and its card says so. */
async function findSwept(target: string, fileIds: readonly string[]): Promise<void> {
  if (fileIds.length === 0) return
  const answers = await Promise.all(fileIds.map((id) => api.fileGone(id))).catch(() => [])
  applySwept(target, fileIds.filter((_, index) => answers[index]))
}

// Texts that arrived while their place's Draft had not been read: the Draft must not put them back into the box.
const arrivedTexts = new Map<string, string[]>()

export function rememberArrived(target: string, text: string): void {
  arrivedTexts.set(target, [...(arrivedTexts.get(target) ?? []), comparable(text)])
}

export function draftWasRead(target: string): void {
  arrivedTexts.delete(target)
}

/** Whether a box's stored Draft holds a text of its place that is in the conversation already. */
export function draftArrived(target: string, body: string): boolean {
  return arrivedTexts.get(target)?.includes(comparable(body)) ?? false
}

/** The text of a send brought back from the tab's storage: an empty box is filled with it, as after a live failure. */
export function restoredText(target: string): string | null {
  const mine = outbox.get(target)
  return mine?.restored && mine.attempt.phase === 'failed' ? mine.attempt.text : null
}

/**
 * Tells whether sending `next` would drop a failed message whose text this box has not held since it was set up (it came
 * up with a Draft of another device): the person is asked first.
 */
export function useUnseenFailure(box: string, boxText: string, attempt: OutboundAttempt | null): (next: string) => boolean {
  const seen = useRef({ box, key: '' })
  if (seen.current.box !== box) seen.current = { box, key: '' }
  if (attempt && comparable(boxText) === comparable(attempt.text)) seen.current.key = attempt.idempotencyKey
  return (next) => attempt?.phase === 'failed' && seen.current.key !== attempt.idempotencyKey && comparable(next) !== comparable(attempt.text)
}

onSessionMemoryCleared(() => {
  loaded.clear()
  sweptWhileSending.clear()
  arrivedTexts.clear()
  outbox.clear()
  handed.clear()
  removing.clear()
  ended += 1
  emit()
})

export function handOver(target: string, text: string): void {
  handed.set(target, text)
  emit()
}

export function takeHandedOver(target: string): string | undefined {
  const text = handed.get(target)
  handed.delete(target)
  return text
}

export function useHandedOver(target: string): string | undefined {
  return useSyncExternalStore(subscribe, () => handed.get(target))
}

// Files of failed sends whose deletion the server has not answered: what holds one is not sent meanwhile.
const removing = new Set<string>()

// A file taken out of the tray after its send failed is no longer part of that message once the server has deleted it:
// it would refuse "Send again" with it for ever. With nothing left to say the row goes too.
onHeldUploadRemoval((fileId) => {
  const holds = (mine: Outbound) => mine.attempt.phase === 'failed' && mine.fileIds.includes(fileId)
  if (![...outbox.values()].some(holds)) return null
  removing.add(fileId)
  changed()
  return (answer) => {
    removing.delete(fileId)
    for (const [target, mine] of answer === 'unknown' ? [] : outbox) {
      if (!holds(mine)) continue
      // Attached: a message has the file. Which one, and so whether this send arrived, the conversation has to say.
      if (answer === 'attached') {
        outbox.set(target, { ...mine, arrived: 'reading' })
        continue
      }
      const fileIds = mine.fileIds.filter((id) => id !== fileId)
      if (fileIds.length === 0 && bodyAsSent(mine.attempt.text) === '') outbox.delete(target)
      else outbox.set(target, { ...mine, fileIds })
    }
    changed()
  }
})

/** The conversation was read for a send one of whose files is attached, and it did not settle the send. */
export function outboundRead(target: string): void {
  const mine = outbox.get(target)
  if (mine?.arrived !== 'reading') return
  outbox.set(target, { ...mine, arrived: 'unseen' })
  changed()
}

/** The place a message is written to: one account, Workspace, conversation and, in a thread, its root. */
export function outboundTarget(userId: string, workspaceId: string, conversationId: string, threadRootId: string | null): string {
  return [userId, workspaceId, conversationId, threadRootId ?? ''].join('/')
}

/** The text as it goes to the server: a line break left at the end (Shift+Enter, then Enter) is not part of the message. */
export function bodyAsSent(text: string): string {
  return text.replace(/\s+$/u, '')
}

/** Everything of a send the server holds its Idempotency-Key to (the Draft it ends is not part of that). */
function signatureOf(text: string, extras: OutboundExtras): string {
  return JSON.stringify([bodyAsSent(text), extras.fileIds, extras.replyToId])
}

/** The place of a new direct message, before there is a conversation: the people in it, in any order, the writer included. */
export function pendingDmTarget(userId: string, workspaceId: string, memberIds: readonly string[]): string {
  return outboundTarget(userId, workspaceId, `dm:${[...new Set(memberIds)].sort().join(',')}`, null)
}

/** A failed send goes where its place went (a new direct message now has its conversation). One still running stays. */
export function moveOutbound(from: string, to: string): void {
  const mine = outbox.get(from)
  if (!mine || mine.attempt.phase !== 'failed' || outbox.has(to)) return
  outbox.delete(from)
  outbox.set(to, mine)
  changed()
}

/**
 * A text as two of them are compared: as it is sent, without what the server rewrites as it stores it (the label and the
 * letter case of a `penfii:` link, CONTRACT 2.2 rule 1).
 */
function comparable(text: string): string {
  return bodyAsSent(text).replace(/\[(?:[^\]\\]|\\.)*\]\((penfii:[^)\s]*)/gu, (_, href: string) => `[](${href.startsWith('penfii:restricted/') ? 'penfii:restricted' : href.toLowerCase()}`)
}

/**
 * Messages of this person that are on screen. Their files are sent, whatever this tab heard of the send: they leave the
 * composer. Whether a failed send has arrived is decided by the message: one with all its files, its text and its reply
 * target is that send (the answer was lost), and its row goes. Another message with some of those files has taken only
 * the files: the row stays with its text, without them. Returns the places and texts of the rows that arrived, so that
 * a box still holding the text can be emptied.
 */
export function outboundDelivered(userId: string, messages: readonly Message[]): Array<{ target: string; text: string }> {
  const sent = new Set(messages.flatMap((message) => (message.authorId === userId ? (message.attachments ?? []).map((file) => file.fileId) : [])))
  if (sent.size === 0) return []
  forgetSentUploads([...sent])
  hydrate(userId)
  const arrived: Array<{ target: string; text: string }> = []
  let touched = false
  for (const [target, mine] of outbox) {
    if (mine.attempt.phase !== 'failed' || !mine.fileIds.some((id) => sent.has(id))) continue
    const rest = mine.fileIds.filter((id) => !sent.has(id))
    const itself = messages.some((message) => message.authorId === userId
      && mine.fileIds.every((id) => message.attachments?.some((file) => file.fileId === id))
      && comparable(message.bodyMd ?? '') === comparable(mine.attempt.text)
      && (message.replyToId ?? null) === mine.replyToId)
    touched = true
    if (itself) arrived.push({ target, text: mine.attempt.text })
    if (itself || (rest.length === 0 && bodyAsSent(mine.attempt.text) === '')) outbox.delete(target)
    else outbox.set(target, { ...mine, fileIds: rest, arrived: undefined })
  }
  if (touched) changed()
  return arrived
}

/** What failed or is still going out to one conversation and its threads: shown when the conversation can no longer be opened. */
export function outboundUnsent(workspaceId: string, conversationId: string): Array<{ part: 'message' | 'reply'; text: string }> {
  return [...outbox].flatMap(([target, mine]) => {
    const [, workspace, conversation, root] = target.split('/')
    if (workspace !== workspaceId || conversation !== conversationId || bodyAsSent(mine.attempt.text) === '') return []
    return [{ part: root ? 'reply' as const : 'message' as const, text: mine.attempt.text }]
  })
}

/** `outboundUnsent`, read again whenever a send of this tab changes: a send that arrives takes its text off the screen. */
export function useOutboundUnsent(workspaceId: string, conversationId: string): Array<{ part: 'message' | 'reply'; text: string }> {
  return JSON.parse(useSyncExternalStore(subscribe, () => JSON.stringify(outboundUnsent(workspaceId, conversationId)))) as Array<{ part: 'message' | 'reply'; text: string }>
}

/** How many of this person's sends in this tab have failed or are not answered yet: a sign-out loses them. */
export function unsentSends(userId: string): number {
  hydrate(userId)
  return [...outbox.keys()].filter((target) => target.startsWith(`${userId}/`)).length
}

export function useOutboundMessage(target: string) {
  hydrate(target.split('/')[0])
  const current = useSyncExternalStore(subscribe, () => outbox.get(target))

  /**
   * `attached` answers which of these files a message of this person already has. A send refused because one of them
   * is attached goes again without those, so a file that had arrived after all does not lock the box.
   */
  async function submit(
    text: string,
    extras: OutboundExtras,
    execute: (idempotencyKey: string, fileIds: string[]) => Promise<void>,
    attached?: (fileIds: string[]) => Promise<readonly string[]>,
  ): Promise<boolean> {
    const before = outbox.get(target)
    // Only the files the server had swept were left of it: there is nothing to send.
    if (before?.attempt.swept && extras.fileIds.length === 0 && bodyAsSent(text) === '') {
      outbox.delete(target)
      changed()
      return false
    }
    if (before?.attempt.phase === 'sending' || before?.arrived === 'reading' || before?.fileIds.some((id) => removing.has(id))) return false
    // The same message again keeps its key: had it reached the server after all, it is not posted twice. Another one
    // takes its own (the server refuses a key that comes back with something else).
    const signature = signatureOf(text, extras)
    const idempotencyKey = before?.keys.get(signature) ?? newIdempotencyKey()
    const keys = new Map(before?.keys).set(signature, idempotencyKey)
    // The same message asked for again, of one a file of which is attached: it stays that.
    const arrived = before?.arrived && before.keys.has(signature) ? before.arrived : undefined
    const restored = before?.restored && before.keys.has(signature) ? true : undefined
    const since = before?.keys.has(signature) ? before.attempt.since : Date.now()
    const mine: Outbound = { ...extras, keys, arrived, restored, attempt: { phase: 'sending', text, idempotencyKey, since } }
    const at = ended
    sweptWhileSending.delete(target)
    flushSync(() => {
      outbox.set(target, mine)
      changed()
    })
    const result = await runTrackedSend({ idempotencyKey, execute: (key) => execute(key, extras.fileIds), onPhase: () => undefined })
    // The session ended meanwhile: nothing of it is brought back. The row is known by its key, not by what it is made
    // of: it can change from the side while its send is under way, and those changes hold.
    const now = ended === at ? outbox.get(target) : undefined
    if (now?.attempt.idempotencyKey !== idempotencyKey) return result.phase === 'sent'
    if (result.phase === 'sent') outbox.delete(target)
    else outbox.set(target, { ...now, attempt: { phase: 'failed', text, idempotencyKey, since, offline: isOfflineRefusal(result.cause), cause: result.cause } })
    changed()
    const late = sweptWhileSending.get(target)
    sweptWhileSending.delete(target)
    if (result.phase !== 'sent' && late) applySwept(target, late)
    if (result.phase !== 'sent' && extras.fileIds.length > 0 && isApiError(result.cause) && result.cause.code === 'validation') {
      await findSwept(target, extras.fileIds)
      return false
    }
    if (result.phase === 'sent' || !attached || !isApiError(result.cause) || result.cause.code !== 'file_attached') return result.phase === 'sent'
    const gone = new Set(await attached(extras.fileIds).catch(() => []))
    const rest = extras.fileIds.filter((id) => !gone.has(id))
    if (rest.length === extras.fileIds.length || outbox.get(target)?.attempt.idempotencyKey !== idempotencyKey) return false
    forgetSentUploads([...gone])
    if (rest.length === 0 && bodyAsSent(text) === '') {
      // Nothing is left to say: all of it had arrived.
      outbox.delete(target)
      changed()
      return true
    }
    return submit(text, { ...extras, fileIds: rest }, execute, attached)
  }

  return {
    attempt: current?.attempt ?? null,
    extras: current ? { fileIds: current.fileIds, replyToId: current.replyToId } : null,
    submit,
    /**
     * The failed message is not sent for now: a file of it is being deleted and the server has not answered, or a
     * message has one of its files and the conversation is being read for which.
     */
    held: current?.arrived === 'reading' || (current?.fileIds.some((id) => removing.has(id)) ?? false),
    /** A message has a file of the failed send, and the conversation has not yet said whether it is that send. */
    reading: current?.arrived === 'reading',
    /**
     * The composer's Send of the same text as such a send: it goes with the row's own files and reply target, under the
     * same key, so that it cannot be posted twice. Null otherwise.
     */
    sameAsArrived: (text: string): OutboundExtras | null =>
      current?.arrived === 'unseen' && current.attempt.phase === 'failed' && bodyAsSent(text) === bodyAsSent(current.attempt.text)
        ? { fileIds: current.fileIds, replyToId: current.replyToId }
        : null,
  }
}
