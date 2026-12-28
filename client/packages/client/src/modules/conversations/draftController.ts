import { getAuthEpoch, isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { errorCode, errorDetails } from '../work/ticketModel'
import { newInputSession } from './draftSession'
import { clearUnsaved, readUnsaved, unsavedKey, writeUnsaved } from './unsavedCopy'

const SAVE_DELAY_MS = 800
/** The pauses before a save that failed for a passing reason is tried again (PFI-258). */
const RETRY_FIRST_MS = 2_000
const RETRY_MOST_MS = 60_000

/** Worth another try: no answer (offline, status 0 from the client; network; timeout), a server error, or "too many requests". A refusal is not. */
const isPassing = (cause: unknown) => !isApiError(cause) || cause.status === 0 || cause.status >= 500 || cause.status === 408 || cause.status === 429

function retryAfterMs(cause: unknown): number {
  const seconds = isApiError(cause) ? (cause.details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds : undefined
  return typeof seconds === 'number' ? seconds * 1000 : 0
}

/**
 * Now, or just past the session the server holds: another device's clock may be ahead of this one, and a session that
 * sorted before its would be refused again and again.
 */
function after(generation: unknown): number {
  const theirs = typeof generation === 'string' ? Number.parseInt(generation.slice(0, 8) + generation.slice(9, 13), 16) : Number.NaN
  return Number.isFinite(theirs) ? Math.max(Date.now(), theirs + 1) : Date.now()
}

/** A box with only white space holds no draft. */
const isBlank = (text: string) => text.trim().length === 0

export type DraftKind = 'CHANNEL_COMPOSE' | 'THREAD_COMPOSE' | 'DM_COMPOSE'

/**
 * What the box is told when another tab (or device) saved a newer Draft for it (QA1-E2E-004). An empty box, or one that
 * already holds the same text, simply takes it. Otherwise nothing is lost without the person knowing:
 *  - `replaced`: the box had not been typed in since its own text was saved, so it shows the newer Draft now, and `undo`
 *    puts its own text back (as the newest Draft, which the other tab is then told about the same way);
 *  - `kept`: the person is typing here, so the box keeps their text, and `use` takes the other Draft instead.
 */
export type DraftNotice =
  | { kind: 'replaced'; undo: () => void }
  | { kind: 'kept'; use: () => void }
  /** The text here begins with text that was sent from another tab: `remove` takes exactly that part off. */
  | { kind: 'sent'; sent: string; remove: () => void }

/** What a tab says when it saved or ended a Draft, for its other tabs. */
type DraftSignal = {
  kind: DraftKind
  contextId: string
  generation: string
  version: number
  body: string | null
  /** A session that began because the one it names was over (sent elsewhere) while text was still being typed on top of it. */
  after?: string
  /** On an end: the text that was sent (not merely cleared), so a tab that typed on after it can say so. */
  sent?: string
}

const CHANNEL_NAME = 'penfii-drafts'

export type DraftController = {
  /** The compose box now holds `text` (Markdown). */
  update: (text: string) => void
  /** The box goes away (another conversation, the screen left): what is waiting to be saved is saved now. */
  dispose: () => void
  /**
   * The input session a message sent now comes from, for the send to end on the server in the same request
   * (`expectedDraft`); null when nothing of it was ever asked of the server, so there is no Draft to end.
   */
  sendingSession: () => string | null
}

/**
 * Keeps what is typed in one compose box as the person's Draft on the server, so it survives a reload, follows them to
 * another device and shows up in Drafts.
 *
 * A Draft belongs to an input session: the time from the box being empty to it being typed in and then sent or emptied.
 * Every save names its session (`generation`), and sending or emptying the box ends it (`closeDraft`, which needs no
 * answer to an earlier save). Sending also names the session in the message itself (`sendingSession`), so the server ends it
 * with the send: the box is emptied only after the answer, and a reload or a closed tab at that moment must not leave the
 * Draft behind. The server refuses a save of an ended or older session, so what is still on its way when the
 * message is sent, or what another tab or a reloaded page sends late, cannot bring the Draft back. This controller also
 * sends one request at a time for its box, so its own saves arrive in the order they were made.
 *
 *  - it fills an empty box from the stored Draft and goes on with that Draft's session;
 *  - it saves a moment after typing stops, and at once when the box goes away with something unsaved;
 *  - it ends the session when the box is emptied (which is also what sending does);
 *  - it takes a newer stored version from another tab and goes on (the person is typing here now);
 *  - it never saves for a session it ended itself, whatever answers arrive late;
 *  - what is not saved yet is also kept in this tab (`unsavedCopy`, given an `owner`), and a save that failed for a
 *    passing reason is tried again with a growing pause, and at once when the network or the tab comes back (PFI-258).
 */
export function createDraftController(options: {
  kind: DraftKind
  contextId: string
  /** The signed-in person, whose unsaved text is kept in this tab; without one, nothing is kept. */
  owner?: string | null
  /** The stored Draft is loaded into an empty box. */
  fill: (body: string) => void
  /** The stored Draft has been asked for and answered: what it would fill has been filled. */
  read?: () => void
  /** The server could not be asked. */
  unread?: () => void
  /** Puts this text in the box, whatever it holds (a newer Draft from another tab, or the person's own text back). */
  replace?: (body: string) => void
  /** A newer Draft from elsewhere could not simply be taken (see `DraftNotice`); null when that no longer applies. */
  notice?: (notice: DraftNotice | null) => void
}): DraftController {
  const { kind, contextId } = options
  const epoch = getAuthEpoch()
  let disposed = false
  /** The current input session; null until something is typed, and again after it ended. */
  let session: string | null = null
  let version: number | null = null
  /** The text of the last save that worked (or the loaded Draft), to save only what changed. */
  let last = ''
  /** A save of this session was asked for: a late one is possible, so ending the session must be told to the server. */
  let started = false
  let latest: string | null = null
  /** The sessions this box ended itself, by sending or emptying it: nothing of them, or that goes on from them, comes back here. */
  const endedHere = new Set<string>()
  /** The session this one goes on from after that was over elsewhere (a message sent in another tab). */
  let continuesFrom: string | null = null
  /** The person typed in this box since it last took a Draft: only then is a newer Draft a replacement to say so about. */
  let typed = false
  /** The session a send is ending (it named it with `sendingSession`): its end tells the other tabs what was sent. */
  let sending: string | null = null
  let timer = 0
  let queue: Promise<unknown> = Promise.resolve()
  const key = options.owner ? unsavedKey(options.owner, kind, contextId) : null
  /** The box shows the tab's copy and nobody has typed on it: if its session turns out to be over, it goes. */
  let restored: string | null = null
  let retryTimer = 0
  let retryPause = 0

  /** Keeps the tab's copy in step with what the server holds: the unsaved text, or nothing. */
  function keep() {
    // After the person's session ended nothing is written back for them (the sign-out has removed it).
    if (!key || latest === null || epoch !== getAuthEpoch()) return
    if (session !== null && latest !== last && !isBlank(latest)) writeUnsaved(key, { generation: session, version, body: latest, ...(sending === session ? { sending: true } : {}) })
    else if (readUnsaved(key)?.generation === session) clearUnsaved(key)
  }

  /** The server holds `body` of session `generation`: a copy of exactly that is not needed any more. */
  function settled(generation: string, body: string, savedVersion: number) {
    if (!key || epoch !== getAuthEpoch()) return
    const copy = readUnsaved(key)
    if (copy?.generation !== generation) return
    if (copy.body === body) clearUnsaved(key)
    else writeUnsaved(key, { ...copy, version: savedVersion })
  }

  function stopRetry() {
    window.clearTimeout(retryTimer)
    retryTimer = 0
  }

  function retryNow() {
    if (retryTimer === 0 || disposed || document.visibilityState === 'hidden') return
    stopRetry()
    const forSession = session
    if (forSession !== null) enqueue(() => save(forSession))
  }

  function retryLater(cause: unknown) {
    if (disposed || epoch !== getAuthEpoch()) return
    stopRetry()
    retryPause = retryPause === 0 ? RETRY_FIRST_MS : Math.min(retryPause * 2, RETRY_MOST_MS)
    retryTimer = window.setTimeout(() => {
      retryTimer = 0
      const forSession = session
      if (forSession !== null) enqueue(() => save(forSession))
    }, Math.max(retryPause, retryAfterMs(cause)))
  }

  const enqueue = (task: () => Promise<void>) => {
    queue = queue.then(task, task).catch(() => undefined)
  }

  function save(forSession: string): Promise<void> {
    return (async () => {
      // The box moved on (the session ended, or another began) before this turn: nothing to do for this one.
      // A restored copy can be saved before the box has reported it back.
      const text = latest ?? restored
      if (session !== forSession || text === null || isBlank(text)) return
      const body = text
      const payload = { schemaVersion: 2 as const, body }
      const send = (expectedVersion: number | undefined) => api.saveDraft({ contextKind: kind, contextId, generation: forSession, expectedVersion, payload })
      try {
        let saved
        try {
          saved = await send(version ?? undefined)
        } catch (cause) {
          if (errorCode(cause) !== 'draft_conflict') throw cause
          // Another tab saved under the same session: take its version and go on.
          saved = await send(Number(errorDetails(cause).currentVersion ?? 0) || undefined)
        }
        settled(forSession, body, saved.version)
        if (session === forSession) {
          stopRetry()
          retryPause = 0
          version = saved.version
          last = body
          tell({ kind, contextId, generation: forSession, version: saved.version, body, ...(continuesFrom ? { after: continuesFrom } : {}) })
        }
      } catch (cause) {
        if (errorCode(cause) === 'draft_closed' && restored !== null && session === forSession && sending === forSession) {
          // The page went away while this text was being sent: it is not brought back.
          dropRestored()
        } else if (errorCode(cause) === 'draft_closed' && session === forSession && !disposed) {
          // Ended elsewhere (another tab sent it, it was discarded in Drafts) or older than a session started elsewhere,
          // while the box holds text the server does not have: this text is theirs, so it starts a session of its own.
          latest ??= restored
          restored = null
          continuesFrom = forSession
          session = newInputSession(after(errorDetails(cause).currentGeneration))
          version = null
          last = ''
          started = true
          const fresh = session
          keep()
          enqueue(() => save(fresh))
        } else if (session === forSession && isPassing(cause)) {
          // The text stays in the box and in the tab's copy, and is tried again.
          retryLater(cause)
        }
        // A refusal is not repeated: the text stays in the box; the next change tries again.
      }
    })()
  }

  function schedule() {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      timer = 0
      if (session === null || disposed) return
      const forSession = session
      started = true
      enqueue(() => save(forSession))
    }, SAVE_DELAY_MS)
  }

  /** The session of the copy in the box is over (sent or cleared elsewhere, discarded): it does not come back. */
  function dropRestored() {
    stopRetry()
    if (key && readUnsaved(key)?.generation === session) clearUnsaved(key)
    session = null
    version = null
    last = ''
    started = false
    restored = null
    latest = ''
    if (!disposed) options.replace?.('')
  }

  function end(text?: string) {
    window.clearTimeout(timer)
    timer = 0
    stopRetry()
    retryPause = 0
    restored = null
    if (key && epoch === getAuthEpoch() && readUnsaved(key)?.generation === session) clearUnsaved(key)
    const ended = session
    // Sent, not just cleared: only then is the text said to have been sent.
    const sent = ended !== null && sending === ended && text !== undefined && !isBlank(text) ? text : undefined
    sending = null
    if (ended !== null) endedHere.add(ended)
    continuesFrom = null
    typed = false
    const askedFor = started
    session = null
    version = null
    last = ''
    started = false
    // Nothing was ever asked of the server for this session: nothing can arrive late, so there is nothing to end there.
    if (ended === null || !askedFor) return
    tell({ kind, contextId, generation: ended, version: Number.MAX_SAFE_INTEGER, body: null, ...(sent ? { sent } : {}) })
    // At once, not behind a save that is still on its way: the server makes the order of the two irrelevant.
    void api.closeDraft(kind, contextId, ended).catch(() => {
      // Best effort: a Draft that could not be ended is replaced by the next session's save.
    })
  }

  const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL_NAME)
  function tell(signal: DraftSignal) {
    try {
      channel?.postMessage(signal)
    } catch {
      // A tab that cannot be told looks again when it gets the focus.
    }
  }

  /** Is `generation`/`otherVersion` newer than what this box goes on from? Sessions are time-ordered (UUIDv7). */
  function isNewer(generation: string, otherVersion: number): boolean {
    if (session === null) return true
    if (generation !== session) return generation > session
    return version === null || otherVersion > version
  }

  /** Another tab or device saved (`body`) or ended (`body` null) a Draft of this box. */
  function heard(signal: DraftSignal) {
    if (disposed || signal.kind !== kind || signal.contextId !== contextId) return
    const local = latest ?? ''
    const untouched = local === last
    if (signal.body === null) {
      // Ended there (sent, or emptied): the same text left here untouched would be sent twice. Typing here is kept.
      if (signal.generation === session && untouched && !isBlank(local)) {
        window.clearTimeout(timer)
        timer = 0
        session = null
        version = null
        last = ''
        started = false
        latest = ''
        stopRetry()
        restored = null
        if (key && readUnsaved(key)?.generation === signal.generation) clearUnsaved(key)
        options.replace?.('')
      } else if (signal.generation === session && !isBlank(local)) {
        // Sent there while text was typed on top of it here: that text is this tab's own, and goes on as a Draft of its own. A
        // session that was sent is never continued (it would put the sent text back into the tab that sent it, F1).
        window.clearTimeout(timer)
        continuesFrom = signal.generation
        session = newInputSession()
        version = null
        last = ''
        started = true
        keep()
        schedule()
        // Its text begins with what was sent: sent as it stands, that would be said twice. Said, with the one action that takes it off.
        const sentText = signal.sent
        if (sentText && local.startsWith(sentText) && local.length > sentText.length) {
          options.notice?.({
            kind: 'sent',
            sent: sentText,
            remove: () => {
              options.notice?.(null)
              const current = latest ?? ''
              // Only that part, and only while the text still begins with it.
              if (!current.startsWith(sentText)) return
              const rest = current.slice(sentText.length)
              latest = rest
              options.replace?.(rest)
              if (isBlank(rest)) {
                if (session !== null) end()
              } else {
                typed = true
                schedule()
              }
            },
          })
        }
      }
      return
    }
    // What this box sent or emptied, and what goes on from it, does not come back into it (F1).
    if (endedHere.has(signal.generation) || (signal.after !== undefined && endedHere.has(signal.after))) return
    if (!isNewer(signal.generation, signal.version)) return
    const body = signal.body
    const adopt = () => {
      window.clearTimeout(timer)
      timer = 0
      typed = false
      continuesFrom = null
      session = signal.generation
      version = signal.version
      last = body
      latest = body
      started = true
      restored = null
      stopRetry()
      if (key) clearUnsaved(key)
    }
    // The same session going on in another tab (the person continued there) is the same Draft: it is simply taken, but only
    // when what it says holds what this box shows. Two tabs that each went on from one base differ, and the one that is
    // taken over is told (PR-M1, M63).
    // A box that only ever showed the Draft (nothing typed here) has no text of its own to put back: it takes the newer one (S4).
    if (isBlank(local) || local === body || (untouched && !typed) || (untouched && signal.generation === session && body.includes(local))) {
      adopt()
      if (local !== body) options.replace?.(body)
      options.notice?.(null)
      return
    }
    if (untouched) {
      const mine = local
      adopt()
      options.replace?.(body)
      options.notice?.({
        kind: 'replaced',
        undo: () => {
          options.notice?.(null)
          // A session of its own, newer than the one it replaced: the other tab is then told the same way, and its text
          // stays one click away there too.
          window.clearTimeout(timer)
          timer = 0
          session = null
          version = null
          last = ''
          started = false
          options.replace?.(mine)
        },
      })
      return
    }
    options.notice?.({
      kind: 'kept',
      use: () => {
        adopt()
        options.replace?.(body)
        options.notice?.(null)
      },
    })
  }

  const onMessage = (event: MessageEvent<DraftSignal>) => heard(event.data)
  channel?.addEventListener('message', onMessage)
  /** Back to this tab: another device may have saved since. */
  async function look() {
    if (disposed || document.visibilityState === 'hidden') return
    try {
      const stored = await api.getDraft(kind, contextId)
      if (stored) heard({ kind, contextId, generation: stored.generation, version: stored.version, body: stored.payload.body })
    } catch {
      // Not reachable now: the next look tries again.
    }
  }
  const onFocus = () => {
    retryNow()
    void look()
  }
  window.addEventListener('online', retryNow)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onFocus)

  /** Shows the server's Draft in a box that holds nothing of its own. */
  function load(stored: { generation: string; version: number; payload: { body: string } }) {
    session = stored.generation
    version = stored.version
    last = stored.payload.body
    started = true
    options.fill(stored.payload.body)
  }

  const copy = key ? readUnsaved(key) : null
  if (copy && !isBlank(copy.body)) {
    // The tab's own unsaved text is shown at once; what the server says decides whether it stays.
    session = copy.generation
    version = copy.version
    sending = copy.sending ? copy.generation : null
    started = true
    restored = copy.body
    options.fill(copy.body)
  }

  // Load the stored Draft into an empty box, or settle the tab's copy against it.
  void (async () => {
    let stored = null
    try {
      stored = await api.getDraft(kind, contextId)
    } catch (cause) {
      // Not reachable: the box starts empty, or keeps the tab's copy and tries to save it later.
      if (!disposed) options.unread?.()
      if (restored !== null && session === copy?.generation && isPassing(cause)) retryLater(cause)
      return
    }
    if (disposed) return
    queueMicrotask(() => options.read?.())
    if (restored === null || !copy) {
      if (stored && session === null) load(stored)
      return
    }
    // Typed on, sent or emptied meanwhile: the box is its own again.
    if (session !== copy.generation || restored === null) return
    if (stored) {
      const same = stored.generation === copy.generation
      const saved = stored.payload.body
      // Our own save whose answer was lost: the server holds a beginning of what is here.
      const behind = same && copy.version === null && copy.body.startsWith(saved)
      const moved = same ? stored.version !== copy.version && !behind : stored.generation > copy.generation
      if (saved === copy.body) {
        if (key) clearUnsaved(key)
        restored = null
        session = null
        load(stored)
        options.replace?.(saved)
        return
      }
      if (moved) {
        // A newer Draft wins the box. The copy is offered back, unless it is of an older session and was being sent.
        const mine = copy.body
        restored = null
        load(stored)
        options.replace?.(saved)
        if (!same && copy.sending) {
          if (key) clearUnsaved(key)
          return
        }
        options.notice?.({
          kind: 'replaced',
          undo: () => {
            options.notice?.(null)
            session = null
            version = null
            last = ''
            started = false
            options.replace?.(mine)
          },
        })
        return
      }
      if (same) version = stored.version
    }
    const forSession = copy.generation
    enqueue(() => save(forSession))
  })()

  return {
    update(text) {
      if (disposed) return
      // The first report of a box that has not shown the restored copy yet is not an emptying.
      if (latest === null && restored !== null && isBlank(text)) return
      const before = latest ?? restored
      if (restored !== null && text !== restored) restored = null
      latest = text
      // Typed in again: a send that was asked for did not end this session (it failed), so a later clear is not a send.
      // The restored copy showing up in the box is not typing: its mark stays.
      if (!isBlank(text) && text !== restored) sending = null
      if (isBlank(text)) {
        // A loaded Draft is not blank, so this is a box that was emptied (sent, or cleared by hand).
        if (session !== null) end(before ?? undefined)
        return
      }
      if (session === null) session = newInputSession()
      // The restored copy showing up in the box is not typing.
      if (text === restored) return
      if (text !== last) typed = true
      keep()
      if (text === last) {
        window.clearTimeout(timer)
        timer = 0
        stopRetry()
        return
      }
      schedule()
    },
    dispose() {
      if (disposed) return
      // What is waiting for the delay is saved now, unless the session of the person it belongs to is over.
      const pending = (timer !== 0 || retryTimer !== 0) && session !== null && latest !== null && !isBlank(latest)
      stopRetry()
      window.clearTimeout(timer)
      timer = 0
      if (pending && epoch === getAuthEpoch()) {
        const forSession = session as string
        started = true
        enqueue(() => save(forSession))
      }
      disposed = true
      channel?.removeEventListener('message', onMessage)
      window.removeEventListener('online', retryNow)
      // After the save above was asked for: its answer still tells the other tabs.
      void queue.then(() => channel?.close())
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    },
    sendingSession() {
      // Text the tab keeps may be sent before any save of it arrived: the send ends its session, so no reload brings it back.
      if (session !== null && !started && key && readUnsaved(key)?.generation === session) started = true
      if (started && session !== null) {
        sending = session
        // Offline the client lets no send leave, so nothing is being sent that could end the session.
        const copy = key && navigator.onLine !== false ? readUnsaved(key) : null
        if (key && copy?.generation === session) writeUnsaved(key, { ...copy, sending: true })
      }
      return started ? session : null
    },
  }
}
