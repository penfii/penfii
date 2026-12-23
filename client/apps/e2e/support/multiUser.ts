import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { passwordFor } from './accounts'
import { isSignInSessionCheck, LazyModules } from './browserProblems'
import { chromium, expect, firefox, webkit, type APIResponse, type Browser, type BrowserContext, type BrowserType, type Page } from '@playwright/test'

/**
 * Several people at once, each in a browser context of their own and, where possible, a browser engine of their own.
 * Every event (action, console, HTTP error, socket error) is written with the person, the engine and a timestamp, so a
 * failure can be told apart as one person's problem or a problem of two people acting together.
 */

export type EngineName = 'chromium' | 'firefox' | 'webkit'
const engines: Record<EngineName, BrowserType> = { chromium, firefox, webkit }


export type Person = { key: string; email: string; name: string; role: string }

/** The accounts `seed-multi-user.sh` makes (same public test password as the other end-to-end accounts). */
export const people = {
  owner: { key: 'owner', email: process.env.E2E_MU_OWNER ?? 'mu-owner@example.test', name: 'MU Owner', role: 'workspace OWNER, Project admin' },
  admin: { key: 'admin', email: process.env.E2E_MU_ADMIN ?? 'mu-admin@example.test', name: 'MU Admin', role: 'workspace ADMIN, not in the Project' },
  member: { key: 'member', email: process.env.E2E_MU_MEMBER ?? 'mu-member@example.test', name: 'MU Member', role: 'workspace MEMBER, Project editor, in the private channel' },
  member2: { key: 'member2', email: process.env.E2E_MU_MEMBER2 ?? 'mu-member2@example.test', name: 'MU Member Two', role: 'workspace MEMBER, Project editor, not in the private channel' },
  outsider: { key: 'outsider', email: process.env.E2E_MU_OUTSIDER ?? 'mu-outsider@example.test', name: 'MU Outsider', role: 'workspace MEMBER, not in the Project' },
} satisfies Record<string, Person>

type LogEntry = { at: string; who: string; kind: string; text: string }

export class Journal {
  readonly entries: LogEntry[] = []
  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true })
  }

  write(who: string, kind: string, text: string) {
    const entry = { at: new Date().toISOString(), who, kind, text }
    this.entries.push(entry)
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`)
    console.log(`${entry.at} [${who}] ${kind}: ${text}`)
  }
}

export class Actor {
  readonly problems: string[] = []
  private static readonly always: RegExp[] = [
    /Service Worker registration blocked by Playwright/,
    /Viewport argument key "interactive-widget" not recognized/,
    /scroll-linked positioning effect/,
    // Playwright reports an intentional WebSocket close as a socket error when a later navigation replaces the route.
    /CLOSE_NORMAL/,
  ]
  private allowed: RegExp[] = [...Actor.always]
  private lastNavigation = 0
  /** Navigations this actor's own steps are making right now (goto, reload, back, forward). */
  private explicitNavigations = 0

  constructor(
    readonly person: Person,
    readonly engine: EngineName,
    readonly context: BrowserContext,
    readonly page: Page,
    readonly journal: Journal,
    readonly baseURL: string,
  ) {
    this.watch(page)
  }

  get tag() {
    return `${this.person.key}@${this.engine}`
  }

  /** Problems that this step causes on purpose (a refused request, say): they are logged, not counted. */
  allow(pattern: RegExp) {
    this.allowed.push(pattern)
  }

  /** Ends a test: hands back what went wrong and forgets what that test allowed. */
  settle(): string[] {
    const problems = this.problems.splice(0)
    this.allowed = [...Actor.always]
    return problems
  }

  private note(kind: string, text: string, expected = false) {
    // Browsers log a refused request to the console as well; it is as expected as the response it reports.
    const logged = /Failed to load resource: the server responded with a status of (\d{3})/.exec(text)
    const reviewed = expected || this.allowed.some((pattern) => pattern.test(text) || (logged !== null && pattern.test(`${logged[1]} `)))
    this.journal.write(this.tag, reviewed ? `${kind} (expected)` : kind, text)
    if (!reviewed) this.problems.push(`${this.tag} ${kind}: ${text}`)
  }

  /**
   * Whether the page is being navigated away from: by one of this actor's own steps that has not returned, or by a navigation
   * that began in the last 2 s. A navigation ends the reads and sockets of the old document before the browser reports the
   * new document's request (Firefox and WebKit report the cut-off first), so the window of the reported requests alone misses
   * the cut-offs of a step that navigates a page which was still reading (after an access change, say).
   */
  private navigating(): boolean {
    return this.explicitNavigations > 0 || Date.now() - this.lastNavigation < 2_000
  }

  private watch(page: Page) {
    const modules = new LazyModules()
    const during = <T>(navigate: () => Promise<T>): Promise<T> => {
      modules.navigationStarts()
      this.explicitNavigations += 1
      return navigate().finally(() => { modules.navigationArrived(); this.explicitNavigations -= 1 })
    }
    const goto = page.goto.bind(page)
    page.goto = (...args) => during(() => goto(...args))
    const reload = page.reload.bind(page)
    page.reload = (...args) => during(() => reload(...args))
    const goBack = page.goBack.bind(page)
    page.goBack = (...args) => during(() => goBack(...args))
    const goForward = page.goForward.bind(page)
    page.goForward = (...args) => during(() => goForward(...args))
    page.on('request', (request) => {
      modules.requested(request)
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) this.lastNavigation = Date.now()
    })
    page.on('requestfinished', (request) => modules.settled(request))
    // React Router changes history without a document request. Reads owned by the old screen can be aborted after
    // that same-document route change too, so treat it as navigation when classifying those expected cancellations.
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      modules.navigationArrived()
      this.lastNavigation = Date.now()
    })
    page.on('console', (message) => {
      if (message.type() !== 'error' && message.type() !== 'warning') return
      const where = message.location().url
      const sessionCheck = /status of 401/.test(message.text()) && Boolean(where) && isSignInSessionCheck(page.url(), where)
      if (modules.isCutOffWarning(message.text())) this.journal.write(this.tag, 'navigation cancellation', `console.${message.type()}: ${message.text()}`)
      else this.note(`console.${message.type()}`, message.text(), sessionCheck)
    })
    page.on('pageerror', (error) => {
      // WebKit reports a fetch that a navigation cut off as "... due to access control checks"; the app's query
      // handles the rejection. Only right after a navigation does it count as that.
      if (this.navigating() && /due to access control checks/.test(error.message)) {
        this.journal.write(this.tag, 'navigation cancellation', `page error: ${error.message}`)
      } else {
        this.note('page error', error.message)
      }
    })
    page.on('requestfailed', (request) => {
      modules.settled(request)
      const reason = request.failure()?.errorText ?? 'unknown'
      if (this.navigating() && /cancel|ABORTED/i.test(reason)) {
        this.journal.write(this.tag, 'navigation cancellation', `${request.method()} ${request.url()} (${reason})`)
      } else {
        this.note('request failed', `${request.method()} ${request.url()} (${reason})`)
      }
    })
    page.on('response', async (response) => {
      if (response.status() < 400) return
      const sessionCheck = response.status() === 401 && isSignInSessionCheck(page.url(), response.url())
      const body = await response.text().catch(() => '')
      this.note('http', `${response.status()} ${response.request().method()} ${response.url()} ${body.slice(0, 300)}`, sessionCheck)
    })
    page.on('websocket', (socket) => {
      this.journal.write(this.tag, 'socket open', socket.url())
      socket.on('socketerror', (error) => {
        if (this.navigating()) this.journal.write(this.tag, 'navigation socket close', `${socket.url()} ${error}`)
        else this.note('socket error', `${socket.url()} ${error}`)
      })
    })
  }

  /** One action of this person, logged before and after, with how long it took. */
  async act<T>(action: string, run: () => Promise<T>): Promise<T> {
    const started = Date.now()
    this.journal.write(this.tag, 'action', `${action} (start)`)
    try {
      const result = await run()
      this.journal.write(this.tag, 'action', `${action} (done in ${Date.now() - started} ms)`)
      return result
    } catch (error) {
      this.journal.write(this.tag, 'action failed', `${action}: ${String(error).slice(0, 500)}`)
      await this.page.screenshot({ path: this.journal.file.replace(/\.jsonl$/, `-${this.tag}-${Date.now()}.png`) }).catch(() => undefined)
      throw error
    }
  }

  /** The API as this person, through the browser context's own cookie jar (so it is the same session). */
  async api(method: string, path: string, body?: unknown): Promise<APIResponse> {
    const response = await this.context.request.fetch(`${this.baseURL}${path}`, {
      method,
      headers: { 'x-penfii-client': '1', 'idempotency-key': randomUUID(), origin: this.baseURL },
      data: body,
    })
    this.journal.write(this.tag, 'api', `${method} ${path} -> ${response.status()}`)
    return response
  }

  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.api(method, path, body)
    const text = await response.text()
    expect(response.status(), `${this.tag} ${method} ${path}: ${text}`).toBeLessThan(300)
    return (text ? JSON.parse(text) : undefined) as T
  }

  async logIn() {
    await this.act('log in through the login screen', async () => {
      await this.page.goto(`${this.baseURL}/login`)
      await this.page.getByLabel('Email').fill(this.person.email)
      await this.page.getByLabel('Password').fill(passwordFor(this.person.email))
      await this.page.getByRole('button', { name: 'Log in' }).click()
      await expect(this.page).not.toHaveURL(/\/login/)
      await expect(this.page.getByRole('button', { name: this.person.name, exact: true })).toBeVisible()
    })
  }
}

/** Opens the engines once and hands out one fresh context (own cookies, own storage) per person. */
export class Stage {
  private readonly browsers = new Map<EngineName, Promise<Browser>>()
  readonly actors: Actor[] = []

  constructor(readonly journal: Journal, readonly baseURL: string) {}

  async enter(person: Person, engine: EngineName): Promise<Actor> {
    let launch = this.browsers.get(engine)
    if (!launch) {
      launch = engines[engine].launch(process.env.E2E_TLS_SPKI ? { args: engine === 'chromium' ? [`--ignore-certificate-errors-spki-list=${process.env.E2E_TLS_SPKI}`] : [] } : undefined).then((browser) => {
        this.journal.write('stage', 'browser', `${engine} ${browser.version()}`)
        return browser
      })
      this.browsers.set(engine, launch)
    }
    const browser = await launch
    const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block', viewport: { width: 1360, height: 900 }, ignoreHTTPSErrors: Boolean(process.env.E2E_TLS_IGNORE_ERRORS) })
    const page = await context.newPage()
    const actor = new Actor(person, engine, context, page, this.journal, this.baseURL)
    this.actors.push(actor)
    await actor.logIn()
    return actor
  }

  settle() {
    return this.actors.flatMap((actor) => actor.settle())
  }

  async close() {
    for (const actor of this.actors) await actor.context.close().catch(() => undefined)
    for (const launch of this.browsers.values()) await launch.then((browser) => browser.close()).catch(() => undefined)
  }
}

/**
 * Resolves when the page's Project socket has said `project.ready` (the server has subscribed it to the change feed),
 * so a test can start a change only once every watcher can hear about it. Call it before the navigation that opens the
 * socket.
 */
export function projectSocketReady(page: Page, timeout = 15_000): Promise<void> {
  return socketReady(page, '/v1/ws/projects/', 'project.ready', timeout)
}

/** Resolves when the page's user socket has said `user.ready`. Call it before the navigation that opens the socket. */
export function userSocketReady(page: Page, timeout = 15_000): Promise<void> {
  return socketReady(page, '/v1/ws/user', 'user.ready', timeout)
}

/** Resolves when the page has opened the selected Conversation socket and sent its read cursor. */
export function conversationSocketReady(page: Page, conversationId: string, timeout = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      page.off('websocket', onSocket)
      reject(new Error(`the socket for conversation ${conversationId} did not send hello`))
    }, timeout)
    const onSocket = (socket: import('@playwright/test').WebSocket) => {
      const url = new URL(socket.url())
      if (url.pathname !== '/v1/ws' || url.searchParams.get('conversationId') !== conversationId) return
      const onFrame = (frame: { payload: string | Buffer }) => {
        if (typeof frame.payload !== 'string' || !frame.payload.includes('"type":"hello"')) return
        clearTimeout(timer)
        page.off('websocket', onSocket)
        socket.off('framesent', onFrame)
        resolve()
      }
      socket.on('framesent', onFrame)
    }
    page.on('websocket', onSocket)
  })
}

function socketReady(page: Page, path: string, ready: string, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      page.off('websocket', onSocket)
      reject(new Error(`the socket ${path} did not say ${ready}`))
    }, timeout)
    const onSocket = (socket: import('@playwright/test').WebSocket) => {
      if (!socket.url().includes(path)) return
      socket.on('framereceived', (frame) => {
        if (String(frame.payload).includes(`"${ready}"`)) {
          clearTimeout(timer)
          page.off('websocket', onSocket)
          resolve()
        }
      })
    }
    page.on('websocket', onSocket)
  })
}

/** Starts the actions of several people in the same tick and waits for all of them (each prepares its screen first). */
export async function together<T extends unknown[]>(...runs: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  return Promise.all(runs.map((run) => run())) as Promise<T>
}
