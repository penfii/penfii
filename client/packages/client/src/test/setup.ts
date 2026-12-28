import { afterAll, afterEach, beforeEach } from 'vitest'
import { claimTab } from '../app/tabDrafts'
import { loadCatalog, loadCatalogPart } from '../i18n/catalog'
import { PART_NAMES } from './catalogParts'

// The app fetches the texts of its language before the first render; a test draws at once, so both languages and every catalog part are in before it starts.
await Promise.all(PART_NAMES.flatMap((name) => [loadCatalogPart('ko-KR', name), loadCatalogPart('en-US', name)]))
await Promise.all([loadCatalog('ko-KR'), loadCatalog('en-US')])

// A query function that returns nothing is a test that forgot to say what the server answers: the screen under test then
// shows its error state and the test can still pass. TanStack reports it with console.error; that now fails the test.
// `console.error` and `console.warn` are otherwise left alone (a test that expects one spies on it).
const unanswered: string[] = []
// So does markup a browser would rearrange (a block inside a paragraph, say), which React reports the same way.
const misnested: string[] = []
const report = console.error.bind(console)
console.error = (...args: unknown[]) => {
  const text = args.map((arg) => (typeof arg === 'string' ? arg : arg instanceof Error ? arg.message : '')).join(' ')
  if (/Query data cannot be undefined/.test(text)) unanswered.push(text.replace(/\s+/g, ' ').slice(0, 300))
  if (/cannot be a (child|descendant) of|cannot contain a nested/.test(text)) misnested.push(text.replace(/\s+/g, ' ').slice(0, 300))
  report(...args)
}
// The app claims the tab's draft id before its first render; a test that sets that id itself claims again.
beforeEach(() => claimTab())

// A browser tab's session (the Work place of a Project, a draft) belongs to one test: the next one opens a new tab.
afterEach(() => {
  if (typeof sessionStorage !== 'undefined') sessionStorage.clear()
})

afterEach(() => {
  const found = misnested.splice(0)
  if (found.length > 0) throw new Error(`Elements are nested as HTML does not allow:\n${found.join('\n')}`)
})

afterEach(() => {
  const found = unanswered.splice(0)
  if (found.length > 0) {
    throw new Error(`A query got no data from the test's mock:\n${found.join('\n')}\nMake the mock return what the real API returns for this call.`)
  }
})

import { failOnRealRequests, installNoNetwork, installOfflineWebSocket } from './noNetwork'

installNoNetwork()
installOfflineWebSocket()
afterEach(failOnRealRequests)
// One that arrives after the last test of a file ended (a timer, a late effect) is reported too.
afterAll(failOnRealRequests)
