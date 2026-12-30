import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test as base, type Page } from '@playwright/test'
import { isSignInSessionCheck, LazyModules, isDriverLayoutWarning } from './browserProblems'

type Watch = {
  /** Starts watching another page (one made with `browser.newContext()`); the test's own `page` is watched already. */
  watchPage: (page: Page) => void
  /** This test causes a problem on purpose: ignore the ones whose text matches. */
  allowProblem: (pattern: RegExp) => void
  /** The watch must report a problem that matches (it is not counted as a failure): proves that the watch sees it. */
  expectProblem: (pattern: RegExp) => void
}

/**
 * `test` with a watch on the browser: console errors/warnings, uncaught errors, failed requests and HTTP errors fail
 * the test, so a screen that looks right cannot hide a browser or server problem.
 */
export const test = base.extend<Watch, { engineRecord: void }>({
  // The engine and its version, for the run record (support/runRecord.ts reads <E2E_ARTIFACTS_DIR>/engines/*.json).
  engineRecord: [
    async ({ browser }, provide, workerInfo) => {
      const root = process.env.E2E_ARTIFACTS_DIR
      if (root) {
        mkdirSync(join(root, 'engines'), { recursive: true })
        const engine = { project: workerInfo.project.name, engine: browser.browserType().name(), version: browser.version() }
        writeFileSync(join(root, 'engines', `${workerInfo.project.name}.json`), `${JSON.stringify(engine)}\n`)
      }
      await provide()
    },
    { scope: 'worker', auto: true },
  ],
  // Firefox and WebKit cannot be given one certificate key to trust (see `E2E_TLS_SPKI`, Chromium only). For a stack behind a
  // private CA, `E2E_TLS_IGNORE_ERRORS=1` lets the browsers that a test starts itself skip the certificate check; the page the
  // runner makes already does through the config. Use it only on a stack that you made, and read a pass as "works in this
  // engine", not as a check of the certificate.
  browser: async ({ browser }, provide) => {
    if (process.env.E2E_TLS_IGNORE_ERRORS) {
      const original = browser.newContext.bind(browser)
      browser.newContext = ((options?: Parameters<typeof original>[0]) => original({ ignoreHTTPSErrors: true, ...options })) as typeof browser.newContext
    }
    await provide(browser)
  },
  watchPage: [
    async ({ page }, provide) => {
      // WebKit does not know the `interactive-widget` viewport hint (it only tunes the on-screen keyboard elsewhere).
      const allowed: RegExp[] = [
        /Viewport argument key "interactive-widget" not recognized/,
        /Service Worker registration blocked by Playwright/,
        /^navigation cancellation:/,
        /^app gave up a refused Workspace read:/,
        /^navigation WebSocket close:/,
        /scroll-linked positioning effect/,
        // Firefox's tracking protection notes a site that was reached by scripted navigations only, with no click in the page
        // (what a test does, on a real domain): its state would be cleared after an hour without activation. Penfii makes no
        // redirect chain through another site; a person's own clicks count as activation.
        /has been classified as a bounce tracker/,
        // The sign-in page asks the server whether a session exists (to take a signed-in person on); for a person who is
        // signed out the answer is 401, and the browser reports that as a failed request and a console error.
        /^sign-in page session check:/,
        // Said by Firefox about the test driver itself (browserProblems.ts).
        /^test driver:/,
      ]
      const problems: string[] = []
      const consoleDetails: Array<Promise<void>> = []
      const checkSocketCloses: Array<() => void> = []
      const observed: string[] = []
      const note = (text: string) => {
        observed.push(text)
        if (!allowed.some((pattern) => pattern.test(text))) {
          problems.push(text)
          console.log(`[browser observation] ${text}`)
        } else {
          console.log(`[browser warning reviewed] ${text}`)
        }
      }
      const watch = (target: Page) => {
        let lastMainNavigationAt = Number.NEGATIVE_INFINITY
        let explicitNavigationCount = 0
        const documentRequests: number[] = []
        const modules = new LazyModules()
        const inaccessibleWorkspaces = new Set<string>()
        const unexplainedCloses: Array<{ at: number; description: string }> = []
        const duringExplicitNavigation = async <T>(navigate: () => Promise<T>): Promise<T> => {
          // Only what the old document asked for, before this navigation starts or until it arrives, can be cut off by it.
          modules.navigationStarts()
          explicitNavigationCount += 1
          try {
            return await navigate()
          } finally {
            modules.navigationArrived()
            explicitNavigationCount -= 1
          }
        }
        const goto = target.goto.bind(target)
        target.goto = (...args) => duringExplicitNavigation(() => goto(...args))
        const reload = target.reload.bind(target)
        target.reload = (...args) => duringExplicitNavigation(() => reload(...args))
        const goBack = target.goBack.bind(target)
        target.goBack = (...args) => duringExplicitNavigation(() => goBack(...args))
        const goForward = target.goForward.bind(target)
        target.goForward = (...args) => duringExplicitNavigation(() => goForward(...args))
        // A navigation (goto, reload, a link) ends the old document's requests and sockets before the new one
        // commits, so its start counts as well as its commit.
        target.on('request', (request) => {
          modules.requested(request)
          if (request.isNavigationRequest() && request.frame() === target.mainFrame()) {
            lastMainNavigationAt = performance.now()
            documentRequests.push(lastMainNavigationAt)
          }
        })
        target.on('requestfinished', (request) => modules.settled(request))
        target.on('framenavigated', (frame) => {
          if (frame !== target.mainFrame()) return
          modules.navigationArrived()
          lastMainNavigationAt = performance.now()
        })
        // Only `/v1/me`, only answered 401, only while the sign-in page is open: any other failure there still counts.
        target.on('console', (message) => {
          if (message.type() !== 'error' && message.type() !== 'warning') return
          if (message.text().includes('JSHandle@object')) {
            // Firefox's text only identifies the handle. Include the Error message without dumping arbitrary logged data.
            const duringExplicitNavigation = explicitNavigationCount > 0
            consoleDetails.push(Promise.all(message.args().map((arg) =>
              arg.evaluate((value: unknown) => value instanceof Error ? `${value.name}: ${value.message}` : '').catch(() => ''),
            )).then((details) => {
              const suffix = details.filter(Boolean).join(' | ')
              // Firefox reports a lazy module import cut off by goto as an Error object. Do not excuse other import failures.
              const cutOffModule = duringExplicitNavigation && details.some((detail) =>
                /^TypeError: error loading dynamically imported module: \S+\.js$/.test(detail),
              )
              note(`${cutOffModule ? 'navigation cancellation: ' : ''}console.${message.type()}: ${message.text()}${suffix ? ` (${suffix})` : ''}`)
            }))
            return
          }
          const where = message.location().url
          const sessionCheck = message.type() === 'error' && /status of 401/.test(message.text()) && Boolean(where) && isSignInSessionCheck(target.url(), where)
          // WebKit logs a rejected lazy import as a TypeError; classify it only while goto/reload/history navigation is
          // in progress. Socket shutdown messages can arrive just after navigation starts, so those use the recent window.
          const recentNavigation = performance.now() - lastMainNavigationAt < 2_000
          const cutOffModule = explicitNavigationCount > 0
            && /^((React Router caught the following error during render )?TypeError: Importing a module script failed\.)$/.test(message.text())
          const cutOffSocket = recentNavigation && (
            /^(WebSocket connection to .* failed: WebSocket is closed before the connection is established\.)$/.test(message.text())
            || /^\[JavaScript Error: "(The connection to wss?:\/\/\S+ was interrupted while the page was loading\.|Firefox can.t establish a connection to the server at wss?:\/\/\S+\.)"/.test(message.text())
          )
          // WebKit names a Cache Storage write that ended with its page (the push record, which every page load writes again).
          const cutOffCache = recentNavigation && message.text() === 'Cache API operation failed: Context is stopped'
          const cutOff = cutOffModule || cutOffSocket || cutOffCache || modules.isCutOffWarning(message.text())
          const driver = isDriverLayoutWarning(target.context().browser()?.browserType().name(), message.text())
          note(`${driver ? 'test driver: ' : sessionCheck ? 'sign-in page session check: ' : cutOff ? 'navigation cancellation: ' : ''}console.${message.type()}: ${message.text()}`)
        })
        target.on('pageerror', (error) => {
          // WebKit reports a fetch that a navigation cut off as "... due to access control checks"; the app's query
          // handles the rejection. Only right after a navigation does it count as that.
          const recentNavigation = performance.now() - lastMainNavigationAt < 2_000
          note(recentNavigation && /due to access control checks/.test(error.message) ? `navigation cancellation: page error: ${error.message}` : `page error: ${error.message}`)
        })
        target.on('requestfailed', (request) => {
          const reason = request.failure()?.errorText ?? 'unknown'
          const expectedAbort = /Load request cancelled|NS_BINDING_ABORTED|ERR_ABORTED/.test(reason)
          const explicitNavigation = explicitNavigationCount > 0
          const recentNavigation = performance.now() - lastMainNavigationAt < 2_000
          const requestUrl = new URL(request.url())
          const cutOffInboxModule = reason === 'NS_ERROR_FAILURE'
            && request.method() === 'GET'
            && /^\/assets\/InboxPage-[\w-]+\.js$/.test(requestUrl.pathname)
            && explicitNavigation
            && modules.wasCutOff(request)
          // A read of a Workspace whose /space the page has already been refused: the page shows "You cannot open this
          // workspace" and the screens that asked for the read are gone, so the app gives it up (pfi121-access-loss-reads
          // holds the Home reads on the wire to prove the order in every engine; security-flows:275 met it by chance).
          const workspace = /^\/v1\/workspaces\/([^/]+)\//.exec(requestUrl.pathname)
          const appGaveUpRefusedRead = request.method() === 'GET' && workspace !== null && inaccessibleWorkspaces.has(workspace[1])
          if (cutOffInboxModule || (expectedAbort && explicitNavigation)) {
            note(`navigation cancellation: ${request.method()} ${request.url()} (${reason})`)
          } else if (expectedAbort && appGaveUpRefusedRead) {
            note(`app gave up a refused Workspace read: ${request.method()} ${request.url()} (${reason})`)
          } else if (expectedAbort && recentNavigation) {
            note(`navigation cancellation: ${request.method()} ${request.url()} (${reason})`)
          } else {
            note(`request failed: ${request.method()} ${request.url()} (${reason})`)
          }
          modules.settled(request)
        })
        target.on('response', (response) => {
          if (response.status() === 403 || response.status() === 404) {
            const responseUrl = new URL(response.url())
            const deniedSpace = response.request().method() === 'GET'
              && /^\/v1\/workspaces\/([^/]+)\/space$/.exec(responseUrl.pathname)
            if (deniedSpace) inaccessibleWorkspaces.add(deniedSpace[1])
          }
          if (response.status() < 400) return
          const sessionCheck = response.status() === 401 && isSignInSessionCheck(target.url(), response.url())
          note(`${sessionCheck ? 'sign-in page session check: ' : ''}${response.status()} ${response.request().method()} ${response.url()}`)
        })
        target.on('websocket', (socket) => socket.on('socketerror', (error) => {
          const at = performance.now()
          const recentNavigation = at - lastMainNavigationAt < 2_000
          const explicitNavigation = explicitNavigationCount > 0
          const description = `${socket.url()} (${error}) at ${target.url()}`
          // The server ends a person's socket with a closing handshake (code 1000) when an access change means the page must
          // read again what it may see; Firefox reports that as a socket event. It is not an error. A dropped connection
          // (CLOSE_ABNORMAL) and every other close still count, on any socket.
          if (/CLOSE_NORMAL/.test(String(error)) && /^\/v1\/ws\/(user|docs\/[^/]+)$/.test(new URL(socket.url()).pathname)) {
            // nothing to report
          } else if ((explicitNavigation || recentNavigation) && /CLOSE_ABNORMAL|closed before the connection is established/.test(String(error))) {
            note(`navigation WebSocket close: ${description}`)
          } else if (/CLOSE_ABNORMAL/.test(String(error))) {
            // Firefox can emit the close before reporting the request for the same page's new document.
            unexplainedCloses.push({ at, description })
          } else {
            note(`WebSocket error: ${description}`)
          }
        }))
        checkSocketCloses.push(() => {
          for (const { at, description } of unexplainedCloses) {
            const unloaded = documentRequests.some((start) => start >= at && start - at <= 100)
            note(`${unloaded ? 'navigation WebSocket close' : 'WebSocket error'}: ${description}`)
          }
        })
      }
      watch(page)
      allowedPatterns.set(page, allowed)
      expectedProblems.set(page, { allowed, observed, patterns: [] })
      await provide(watch)
      await Promise.all(consoleDetails)
      for (const check of checkSocketCloses) check()
      for (const pattern of expectedProblems.get(page)?.patterns ?? []) {
        expect(observed.some((text) => pattern.test(text)), `the watch reported a problem that matches ${pattern}`).toBe(true)
      }
      expect(problems, 'the browser reported problems').toEqual([])
    },
    { auto: true },
  ],
  allowProblem: async ({ page, watchPage: _watch }, provide) => {
    await provide((pattern) => { allowedPatterns.get(page)?.push(pattern) })
  },
  expectProblem: async ({ page, watchPage: _watch }, provide) => {
    await provide((pattern) => {
      const entry = expectedProblems.get(page)
      entry?.patterns.push(pattern)
      entry?.allowed.push(pattern)
    })
  },
})

const expectedProblems = new WeakMap<Page, { allowed: RegExp[]; observed: string[]; patterns: RegExp[] }>()
const allowedPatterns = new WeakMap<Page, RegExp[]>()

export { expect }
