import { isApiError } from '@penfii/api-client'

/**
 * The connection policy of every live socket (user, Project, conversation): when to connect, how long to wait after a
 * failure, when to stop. What the frames mean, and what to send first, stays with each socket: the caller gives
 * `onFrame` and `hello` and this reconnects around them. In particular what a reconnect has to catch up on (the Project's
 * `lastSeq`, the conversation's cursor) is the caller's, and `hello` is asked for again on every connection.
 *
 *  - Failures wait 1 s, 2 s, 4 s … up to 30 s, each with full jitter (a random delay up to that), so clients of a
 *    restarted server do not return together. The count starts again once the server has answered.
 *  - A person closing it (`close()`, the screen left, the session ended) is not a failure and is never retried.
 *  - A socket the server refuses cannot be told from one that is down: the browser reports no status. After a few
 *    connections that never got an answer, `probe` (one ordinary request) asks. When it says the person may not
 *    open this (401, 403, 404) the socket stops and `onStop` is told; any other answer is a server that is down, and
 *    the attempts go on.
 *  - A server that knows the person lost what the socket shows (removed from the channel or the Project) ends it with
 *    close code 4404 (`CLOSE_GONE`). That is a normal end: `onStop(404)` at once, no probe and no further attempt, so
 *    the browser shows no failed request.
 *  - A server that ends it because the session is over (close code 4401) has `probe` asked at once, so the sign-in shows
 *    without waiting for three refused attempts.
 *  - Offline, no attempt is made; coming back online, or the tab becoming visible, tries at once.
 *  - A connection can die without a close event (the machine slept, the network changed). A server that sends heartbeats
 *    says how often (`heartbeatSec` in a frame); such a connection that is silent for twice that and 5 s more is dropped as
 *    failed. One that never said so (an older server) is never dropped for being silent.
 */
const BASE_MS = 1000
const CAP_MS = 30000
/** A connection that stayed open this long counts as having worked, even if the server sent nothing. */
const STABLE_MS = 10000
/** Connections in a row that got no answer before `probe` is asked. */
const UNANSWERED_BEFORE_PROBE = 3
const silenceLimitMs = (heartbeatSec: number) => (2 * heartbeatSec + 5) * 1000

/** The `heartbeatSec` a frame carries, if it does. Only frames that can carry one are parsed. */
function heartbeatSecOf(data: string): number | null {
  if (!data.includes('"heartbeatSec"')) return null
  try {
    const sec = (JSON.parse(data) as { heartbeatSec?: unknown }).heartbeatSec
    return typeof sec === 'number' && sec > 0 ? sec : null
  } catch {
    return null
  }
}

/** Close code of a server that says the person may no longer open what this socket shows. */
export const CLOSE_GONE = 4404
/** Close code of a server that says the session this socket was opened with is over. */
export const CLOSE_SESSION = 4401

export type LiveSocketOptions = {
  /** The path of the socket, e.g. `/v1/ws/user`; called for every connection. */
  path: () => string
  /** The first message of a connection (null: none). Called again for every connection. */
  hello?: () => unknown
  onFrame: (data: string) => void
  /** The socket opened; `reconnected` is false for the first connection. */
  onOpen?: (reconnected: boolean) => void
  /** The connection closed, or a new attempt failed. Not called for `close()`. */
  onDown?: () => void
  /**
   * Until when (ms, `Date.now()`) the connection is taken as alive, told at every frame of one that sends heartbeats;
   * null when a new connection starts, which has not said whether it does.
   */
  onAliveUntil?: (deadline: number | null) => void
  /** A connection that has not sent a frame of this type this long after it was started is dropped as failed. */
  ready?: { type: string; withinMs: number }
  /** One ordinary request that fails (401, 403, 404) when this person may not use the socket. */
  probe?: () => Promise<unknown>
  /** The probe said the person may not open it: no more attempts. */
  onStop?: (status: number) => void
  /** For tests. */
  random?: () => number
}

export type LiveSocket = { close: () => void }

export function backoffMs(failures: number, random: () => number): number {
  return Math.floor(random() * Math.min(CAP_MS, BASE_MS * 2 ** Math.max(0, failures - 1)))
}

/** Every socket that is open or waiting to reconnect, so a sign-out can stop them all at once. */
const openSockets = new Set<LiveSocket>()

/** True from `closeAllLiveSockets` until `allowLiveSockets`: a screen that still shows opens no socket for a session that is over. */
let sessionOver = false

/**
 * Stops every live socket now (a sign-out was asked for, the session ended). A socket never reconnects after this, and
 * the screens that still hold one close it again harmlessly when they unmount. No new one opens until `allowLiveSockets`.
 */
export function closeAllLiveSockets(): void {
  sessionOver = true
  for (const socket of [...openSockets]) socket.close()
}

/** The signed-in screens are gone (the sign-in page is shown): sockets open again for whoever signs in next. */
export function allowLiveSockets(): void {
  sessionOver = false
}

export function openLiveSocket(options: LiveSocketOptions): LiveSocket {
  if (typeof WebSocket !== 'function' || sessionOver) return { close: () => undefined }
  const random = options.random ?? Math.random
  let socket: WebSocket | null = null
  let stopped = false
  let timer = 0
  let stableTimer = 0
  let failures = 0
  let unanswered = 0
  let everOpened = false
  let probing = false
  // The watch over the current connection: how long it may be silent (0: it never said it sends heartbeats), when it was
  // last heard, and the timer of whichever limit applies.
  let silenceLimit = 0
  let heardAt = 0
  let silenceTimer = 0

  const clearWatch = () => {
    window.clearTimeout(silenceTimer)
    silenceTimer = 0
    silenceLimit = 0
  }

  const clearTimers = () => {
    window.clearTimeout(timer)
    window.clearTimeout(stableTimer)
    clearWatch()
    timer = 0
    stableTimer = 0
  }

  /** Lets go of the connection without waiting for its close event, which a dead one may never send. */
  const detach = () => {
    const open = socket
    socket = null
    if (!open) return null
    open.onopen = null
    open.onmessage = null
    open.onclose = null
    return open
  }

  /** The current connection is taken as failed: told as down, closed, and tried again with the usual waits. */
  function fail() {
    window.clearTimeout(stableTimer)
    clearWatch()
    const dead = detach()
    if (!dead) return
    options.onDown?.()
    dead.close()
    schedule()
  }

  /** A frame arrived on the current connection. */
  function heard(data: string) {
    heardAt = Date.now()
    const sec = heartbeatSecOf(data)
    if (sec !== null) silenceLimit = silenceLimitMs(sec)
    if (options.ready && silenceTimer && silenceLimit === 0) {
      // Still waiting for the ready frame: nothing else ends that wait.
      if (!data.includes(`"${options.ready.type}"`)) return
    }
    window.clearTimeout(silenceTimer)
    silenceTimer = 0
    if (silenceLimit === 0) return
    silenceTimer = window.setTimeout(fail, silenceLimit)
    options.onAliveUntil?.(heardAt + silenceLimit)
  }

  /** Back from sleep or from being hidden, where timers run late: a connection silent too long is replaced at once. */
  const replaceIfSilent = () => {
    if (stopped || !socket || silenceLimit === 0 || Date.now() - heardAt <= silenceLimit) return
    fail()
    window.clearTimeout(timer)
    timer = 0
    connect()
  }

  const schedule = () => {
    if (stopped || timer) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    failures += 1
    timer = window.setTimeout(() => {
      timer = 0
      connect()
    }, backoffMs(failures, random))
  }

  const healthy = () => {
    failures = 0
    unanswered = 0
  }

  async function checkAllowed(): Promise<boolean> {
    if (!options.probe || probing) return true
    probing = true
    try {
      await options.probe()
      return true
    } catch (caught) {
      if (isApiError(caught) && (caught.status === 401 || caught.status === 403 || caught.status === 404)) {
        if (!stopped) {
          stopped = true
          clearTimers()
          options.onStop?.(caught.status)
        }
        return false
      }
      return true
    } finally {
      probing = false
    }
  }

  function connect() {
    if (stopped) return
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const current = new WebSocket(`${protocol}//${window.location.host}${options.path()}`)
    socket = current
    let answered = false
    clearWatch()
    options.onAliveUntil?.(null)
    if (options.ready) silenceTimer = window.setTimeout(fail, options.ready.withinMs)
    current.onopen = () => {
      options.onOpen?.(everOpened)
      everOpened = true
      const say = (hello: unknown) => {
        if (hello !== undefined && hello !== null && socket === current) current.send(JSON.stringify(hello))
      }
      const hello = options.hello?.()
      // A hello that has to wait for something is sent on the connection it was asked for, or not at all.
      if (hello instanceof Promise) void hello.then(say)
      else say(hello)
      stableTimer = window.setTimeout(() => {
        answered = true
        healthy()
      }, STABLE_MS)
    }
    current.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      if (!answered) {
        answered = true
        healthy()
      }
      heard(event.data)
      options.onFrame(event.data)
    }
    current.onclose = (event) => {
      if (socket === current) socket = null
      window.clearTimeout(stableTimer)
      clearWatch()
      if (stopped) return
      options.onDown?.()
      if (event.code === CLOSE_GONE) {
        stopped = true
        clearTimers()
        options.onStop?.(404)
        return
      }
      // The session ended: ask the one ordinary request now (it answers 401 and the app shows the sign-in) instead of
      // after three refused attempts. If this browser still has a session, it goes on as for any other close.
      const sessionEnded = event.code === CLOSE_SESSION
      if (!answered) unanswered += 1
      if (sessionEnded || unanswered >= UNANSWERED_BEFORE_PROBE) {
        void checkAllowed().then((allowed) => {
          if (allowed) schedule()
        })
        return
      }
      schedule()
    }
  }

  const retryNow = () => {
    replaceIfSilent()
    if (stopped || socket || probing) return
    window.clearTimeout(timer)
    timer = 0
    connect()
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible') retryNow()
  }
  window.addEventListener('online', retryNow)
  window.addEventListener('pageshow', replaceIfSilent)
  document.addEventListener('resume', replaceIfSilent)
  document.addEventListener('visibilitychange', onVisible)
  // Not in the same turn: a screen that mounts and unmounts at once (StrictMode) opens nothing.
  timer = window.setTimeout(() => {
    timer = 0
    connect()
  }, 0)

  const handle: LiveSocket = {
    close() {
      openSockets.delete(handle)
      stopped = true
      clearTimers()
      window.removeEventListener('online', retryNow)
      window.removeEventListener('pageshow', replaceIfSilent)
      document.removeEventListener('resume', replaceIfSilent)
      document.removeEventListener('visibilitychange', onVisible)
      detach()?.close()
    },
  }
  openSockets.add(handle)
  return handle
}
