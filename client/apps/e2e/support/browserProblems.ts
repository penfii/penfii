import type { Request } from '@playwright/test'

/** The sign-in page checks for an existing session. A 401 from this one endpoint is expected. */
export function isSignInSessionCheck(pageUrl: string, requestUrl: string): boolean {
  return new URL(pageUrl).pathname === '/login' && new URL(requestUrl).pathname === '/v1/me'
}

const DRIVER_LAYOUT_WARNING = /^\[JavaScript Warning: "Layout was forced before the page was fully loaded\. If stylesheets are not yet loaded this may cause a flash of unstyled content\." \{file: "chrome:\/\/juggler\/content\/content\/main\.js" line: \d+\}\]$/

/**
 * Firefox's warning about Playwright's own script (juggler), not about a page of ours: a context with `isMobile` gets it on a
 * static page that has no script and no stylesheet (15 of 15 loads), and never with only a viewport or `hasTouch`.
 */
export function isDriverLayoutWarning(engine: string | undefined, text: string): boolean {
  return engine === 'firefox' && DRIVER_LAYOUT_WARNING.test(text)
}

const LAZY_MODULE = /^\/assets\/[\w.-]+\.js$/
const FIREFOX_MODULE_WARNING = /^\[JavaScript Warning: "Loading failed for the module with source “([^”]+)”\." \{file: "[^"]*" line: \d+\}\]$/

/**
 * The script modules one page has on the wire, and those an explicit navigation (goto, reload, back, forward) found there or
 * that the old document still asked for before the new one took its place: only those can be cut off by it. Firefox reports
 * such a cut-off as a console warning that names the module's address.
 */
export class LazyModules {
  private readonly pending = new Set<Request>()
  private readonly cutOff = new WeakSet<Request>()
  /** Addresses whose warning is still to come, one for each cut-off load. */
  private unwarned: string[] = []
  /** From the start of an explicit navigation until the new document is in place (or the navigation is over). */
  private leaving = false

  requested(request: Request) {
    if (request.method() !== 'GET' || !LAZY_MODULE.test(new URL(request.url()).pathname)) return
    // Asked for again (by the next document): what that load says is its own.
    this.unwarned = this.unwarned.filter((url) => url !== request.url())
    this.pending.add(request)
    if (this.leaving) this.cutsOff(request)
  }

  settled(request: Request) {
    this.pending.delete(request)
  }

  navigationStarts() {
    this.leaving = true
    for (const request of this.pending) this.cutsOff(request)
  }

  /** The new document is in place, or the navigation is over: what is asked for from now on is not cut off by it. */
  navigationArrived() {
    this.leaving = false
  }

  private cutsOff(request: Request) {
    if (this.cutOff.has(request)) return
    this.cutOff.add(request)
    this.unwarned.push(request.url())
  }

  wasCutOff(request: Request): boolean {
    return this.cutOff.has(request)
  }

  /**
   * Whether this console text is Firefox's warning of a load that a navigation cut off; each cut-off has one. A module the
   * old document was reading from the cache has no request here, so until the new document is in place its warning counts
   * too: a load that really fails is also reported as a failed request.
   */
  isCutOffWarning(text: string): boolean {
    const url = FIREFOX_MODULE_WARNING.exec(text)?.[1]
    if (url === undefined) return false
    const at = this.unwarned.indexOf(url)
    if (at < 0) return this.leaving && LAZY_MODULE.test(new URL(url).pathname)
    this.unwarned.splice(at, 1)
    return true
  }
}
