import type { WatchTargetKind } from '@penfii/contracts'
import type { WriteObserver } from './types'

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export function newIdempotencyKey(): string {
  return crypto.randomUUID()
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  return request(path, options) as Promise<T>
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}

export function isNotFound(error: unknown): boolean {
  return isApiError(error) && error.status === 404 && error.code === 'not_found'
}

export function isUnauthorized(error: unknown): boolean {
  return isApiError(error) && error.status === 401
}

export function isVersionConflict(error: unknown): boolean {
  return isApiError(error) && error.code === 'version_conflict'
}

/** 503 from a database that could not serve the request right now. Other 503s (search, collab) are not this. */
export function isDbUnavailable(error: unknown): boolean {
  return isApiError(error) && error.status === 503 && error.code === 'db_unavailable'
}

/** The longest the page waits for a sign-out to answer. */
export const LOGOUT_WAIT_MS = 10_000

type UnauthorizedHandler = () => void

/**
 * Counts sessions of this tab. Every request remembers the number it started under; a request that finishes
 * after `endSession` (logout, expired session, another person signing in) is refused instead of handed to
 * code that would write its answer into the next person's state.
 */
let authEpoch = 0

const inFlight = new Set<AbortController>()

/**
 * The signal TanStack Query gives a query function: the request made while `fn` runs (the call into the client, in its
 * synchronous part) is aborted with it, so a query that is no longer wanted stops on the wire.
 *   queryFn: ({ signal }) => withSignal(signal, () => api.getTicket(id))
 */
let nextSignal: AbortSignal | undefined

let writeObserver: WriteObserver | null = null

export function setWriteObserver(observer: WriteObserver | null): void {
  writeObserver = observer
}

export function withSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  nextSignal = signal
  try {
    return fn()
  } finally {
    nextSignal = undefined
  }
}

export function getAuthEpoch(): number {
  return authEpoch
}

/** Starts a new session epoch: aborts what is on the wire and makes every earlier request's answer unusable. */
export function endSession(): void {
  authEpoch += 1
  for (const controller of inFlight) controller.abort()
  inFlight.clear()
}

let unauthorizedHandler: UnauthorizedHandler | null = null

/** The error code of a wrong code given to a signed-in two-step verification action. */
export const MFA_CODE_INVALID = 'mfa_code_invalid'

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler
}

type RefusalHandler = (error: ApiError) => void

let refusalHandler: RefusalHandler | null = null

/** Codes a write gets back from a Project or channel that is archived or in the trash (PFI-156). */
const LIFECYCLE_REFUSALS = new Set(['project_archived', 'project_trashed', 'channel_read_only', 'channel_trashed'])

const LIFECYCLE_COMMAND = /\/v1\/(projects|channels)\/[^/]+\/commands\/(archive|unarchive|trash|restore-from-trash)$/

/**
 * Hears every write that an archived or trashed place refused, whichever screen sent it, so that none of them can fail
 * without a reason in the person's language. The commands that archive and restore answer for themselves and are left out.
 */
export function setRefusalHandler(handler: RefusalHandler | null): void {
  refusalHandler = handler
}

type WriteBlocker = () => boolean

let writeBlocker: WriteBlocker | null = null

let blockedListener: (() => void) | null = null

/**
 * While the blocker answers true no request that changes data leaves the browser: it fails at once with
 * `ApiError(0, 'offline')`, and `onBlocked` is told so the app can say why. One place stops every write, whichever screen or mutation asks for it.
 */
export function setWriteBlocker(blocker: WriteBlocker | null, onBlocked?: () => void): void {
  writeBlocker = blocker
  blockedListener = onBlocked ?? null
}

/** For a write that does not go through `request` (a file upload): throws what `request` would throw. */
export function assertWritable(quiet = false): void {
  if (!writeBlocker?.()) return
  if (!quiet) blockedListener?.()
  throw new ApiError(0, 'offline', 'You are offline')
}

export function subscriptionPath(kind: WatchTargetKind, targetId: string): string {
  const base = kind === 'TICKET' ? 'tickets' : kind === 'PROJECT' ? 'projects' : 'messages'
  return `/v1/${base}/${targetId}/subscription`
}

type Query = Record<string, string | number | boolean | undefined>

type RequestOptions = {
  /** A write the app makes by itself (the draft of what is being typed, read marks, visits, the sign-out): refused offline like any other, but nothing is said about it. */
  quiet?: boolean
  /** A POST that changes nothing. */
  reads?: boolean
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  /** Sent as the body instead of JSON. Used for the profile photo. */
  rawBody?: Blob
  contentType?: string
  idempotencyKey?: string
  query?: Query
  /** A 401 here answers a password the caller sent; it does not say the session ended. */
  answersUnauthorized?: boolean
  /** A 401 with this error code answers a code the caller sent; any other 401 still means the session ended. */
  answersUnauthorizedCode?: string
  /** Aborts the request (a query that is no longer needed). */
  signal?: AbortSignal
  /** The request is finished by the browser even if the page is left or reloaded meanwhile (small bodies only). */
  keepalive?: boolean
}

/**
 * When a person last used this page (a pointer, key, touch or wheel). A request made after a long quiet spell is the page
 * working by itself (the unread count's timer, a refresh after another person's change), not the person, and is marked as
 * background: the server does not count it as activity, so an abandoned tab does not keep a long session alive.
 */
let lastUserInput = Date.now()

/** How long without input before the page's requests are background traffic. */
export const BACKGROUND_AFTER_MS = 5 * 60 * 1000

export function noteUserInput(at: number = Date.now()): void {
  lastUserInput = at
}

/** Starts noting input on `target` (the window); returns the function that stops it. */
export function watchUserInput(target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>): () => void {
  const note = () => noteUserInput()
  const events = ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const
  for (const name of events) target.addEventListener(name, note, { capture: true, passive: true })
  return () => {
    for (const name of events) target.removeEventListener(name, note, { capture: true })
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function withQuery(path: string, query: Query | undefined): string {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `${path}?${text}` : path
}

export function pageQuery(limit: number | undefined, before: string | number | null | undefined): Query {
  return { limit, before: before ?? undefined }
}

function extraDetails(data: Record<string, unknown>): unknown {
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (key === 'code' || key === 'message' || key === 'details') continue
    extra[key] = value
  }
  return Object.keys(extra).length > 0 ? extra : undefined
}

function errorBody(text: string, status: number): { code: string; message: string; details?: unknown } {
  try {
    const data = JSON.parse(text) as unknown
    if (isRecord(data)) {
      return {
        code: typeof data.code === 'string' ? data.code : 'error',
        message: typeof data.message === 'string' ? data.message : `HTTP ${String(status)}`,
        details: data.details ?? extraDetails(data),
      }
    }
  } catch {
    // Non-JSON error bodies stay generic so the UI never treats markup as a message.
  }
  return { code: 'error', message: `HTTP ${String(status)}` }
}

export async function request(path: string, options: RequestOptions = {}): Promise<unknown> {
  const method = options.method ?? 'GET'
  // A read sent as a POST (its question is too long for an address) is not a write: nothing is blocked or marked for it.
  const writes = method !== 'GET' && !options.reads
  if (writes) assertWritable(options.quiet)
  const headers = new Headers()
  headers.set('Accept', 'application/json')
  if (options.rawBody) headers.set('Content-Type', options.contentType ?? 'application/octet-stream')
  else if (options.body !== undefined) headers.set('Content-Type', 'application/json')
  if (method !== 'GET') headers.set('X-Penfii-Client', '1')
  if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey)
  if (Date.now() - lastUserInput > BACKGROUND_AFTER_MS) headers.set('X-Penfii-Background', '1')
  const observer = writes ? writeObserver : null
  const writeId = observer ? crypto.randomUUID() : undefined
  if (writeId) headers.set('X-Penfii-Write-Id', writeId)

  const epoch = authEpoch
  const controller = new AbortController()
  inFlight.add(controller)
  const given = options.signal ?? nextSignal
  nextSignal = undefined
  const signal = given ? AbortSignal.any([given, controller.signal]) : controller.signal
  if (observer && writeId) observer.sent(writeId)
  let answered = false
  try {
    const result = await send(path, options, method, headers, signal, epoch)
    answered = true
    return result
  } catch (error) {
    // A refusal is an answer too; 408 is a proxy or the server giving up on a request that may still be carried out.
    answered = isApiError(error) && error.status > 0 && error.status < 500 && error.status !== 408
    throw error
  } finally {
    inFlight.delete(controller)
    if (observer && writeId) observer.settled(writeId, answered)
  }
}

async function send(path: string, options: RequestOptions, method: string, headers: Headers, signal: AbortSignal, epoch: number): Promise<unknown> {
  const response = await fetch(withQuery(path, options.query), {
    method,
    credentials: 'include',
    headers,
    signal,
    keepalive: options.keepalive,
    body: options.rawBody ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
  })

  // The body is read before the unauthorized handler runs: the handler ends the session and aborts what is in flight.
  const text = await response.text()

  // A wrong password on these is an answer to the question asked, not an expired session.
  if (
    response.status === 401 &&
    !options.answersUnauthorized &&
    !(options.answersUnauthorizedCode !== undefined && errorBody(text, 401).code === options.answersUnauthorizedCode) &&
    path !== '/v1/session/login' &&
    path !== '/v1/me/reauth/password'
  ) {
    unauthorizedHandler?.()
  }

  if (!response.ok) {
    const parsed = errorBody(text, response.status)
    const refused = new ApiError(response.status, parsed.code, parsed.message, parsed.details)
    if (method !== 'GET' && response.status === 409 && LIFECYCLE_REFUSALS.has(parsed.code) && !LIFECYCLE_COMMAND.test(path)) refusalHandler?.(refused)
    throw refused
  }
  // An answer to a question asked under an earlier session is not for whoever is signed in now.
  if (epoch !== authEpoch) throw new ApiError(0, 'session_changed', 'The session changed')
  if (response.status === 204 || text.trim() === '') return undefined
  return JSON.parse(text) as unknown
}
