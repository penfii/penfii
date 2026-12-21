import { cleanup, configure } from '@testing-library/react'
import { afterEach, beforeEach } from 'vitest'

// The baseline window of the tests: no media query matches, which is the desktop path of every component. jsdom 31.1 and later
// has a matchMedia of its own that answers from jsdom's 1024 px window, so `(max-width: 1100px)` would match and put the Docs
// panel in a sheet; this one is installed over it, at load and before each test (a test that deletes or replaces matchMedia
// gets the baseline back). A test that needs a width or a changing query replaces it (test/viewport.ts).
function installBaselineMatchMedia() {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  })
}
installBaselineMatchMedia()
beforeEach(installBaselineMatchMedia)

// jsdom has no modal dialogs; an open attribute is all the tests need to see the content.
if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open')
  }
}

// The tests were written for a Korean browser; the locale tests below set their own.
Object.defineProperty(navigator, 'language', { value: 'ko-KR', configurable: true })
Object.defineProperty(navigator, 'languages', { value: ['ko-KR', 'ko'], configurable: true })

// findBy*/waitFor default to 1 s; a loaded CI runner (shared NAS, 2-core GitHub) can miss that without any bug.
configure({ asyncUtilTimeout: 5000 })

afterEach(() => {
  cleanup()
  localStorage.clear()
})
