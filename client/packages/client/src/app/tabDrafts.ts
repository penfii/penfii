/**
 * Unsaved text kept in this browser, one draft per tab (M52, SI-10). Two tabs writing the same thing keep two drafts,
 * so one tab's save or post never removes the other tab's text. A tab keeps its id in sessionStorage (it survives a
 * reload of that tab) and holds a Web Lock for as long as it is open, so another tab can tell a draft that is still
 * being written from one whose tab is gone. The id is claimed once, before the first render (`claimTab`): a duplicated
 * tab gets a copy of sessionStorage, finds the lock taken and starts with an id (and drafts) of its own (PFI-245).
 *
 * The rule when something is opened for writing: the tab's own draft first; otherwise the newest draft of a closed
 * tab, which this tab takes over; the rest stay where they are and are counted, so they can be offered next time.
 * Where the browser cannot say that a tab is closed, its draft is copied instead of moved (`takeDraft`).
 * Keys are `<base>:<tab>`; the bare `<base>` is a draft kept before tabs were told apart and counts as a closed tab's.
 * Every key starts with `penfii.`, so the sign-out boundary removes them with the rest of the person's state.
 */

const TAB_KEY = 'penfii.tab.id'
const LOCK_PREFIX = 'penfii.tab:'
/** Held for the moment one draft changes hands. Not under `LOCK_PREFIX`, which counts as an open tab. */
const ADOPT_PREFIX = 'penfii.adopt:'
/** `<this>:<own key>`: where a copied draft came from, so that saving it can remove an unchanged original. */
const SOURCE_PREFIX = 'penfii.draftSource:'
/** How long the first render waits for the browser to answer about the lock. */
export const CLAIM_WAIT_MS = 1000

/** This page's tab id; null until claimed, and no draft is read or written without it. */
let tab: string | null = null
let release: (() => void) | null = null
let holding: Promise<unknown> | null = null
let watching = false

function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

function storedId(): string | null {
  try {
    return sessionStorage.getItem(TAB_KEY)
  } catch {
    return null
  }
}

function storeId(id: string): void {
  try {
    sessionStorage.setItem(TAB_KEY, id)
  } catch {
    // A refused sessionStorage: the id lives as long as this page.
  }
}

/**
 * Takes the lock of `id` if nobody holds it, and keeps it until the page goes (or `release`). False when another tab
 * holds it. A browser without Web Locks, or a failed request, answers true: nothing better is known. With `limit`, an
 * answer that takes too long counts as refused and a lock granted after that is let go.
 */
function hold(id: string, limit: boolean): Promise<boolean> {
  return new Promise((resolve) => {
    let late = false
    const timer = limit ? setTimeout(() => {
      late = true
      resolve(false)
    }, CLAIM_WAIT_MS) : undefined
    const answer = (free: boolean) => {
      clearTimeout(timer)
      resolve(free)
    }
    try {
      if (!navigator.locks) {
        answer(true)
        return
      }
      holding = navigator.locks.request(LOCK_PREFIX + id, { ifAvailable: true }, (lock) => {
        // Granted after we gave up: holding it would show a tab nobody uses as open, and hide its drafts.
        if (late) return undefined
        answer(lock !== null)
        if (lock === null) return undefined
        return new Promise<void>((done) => { release = done })
      }).catch(() => answer(true))
    } catch {
      answer(true)
    }
  })
}

async function claim(previous: string | null): Promise<void> {
  if (previous && await hold(previous, true)) {
    tab = previous
  } else {
    const id = newId()
    // Nobody else knows this id: there is nothing to wait for, and however late the lock comes, it is this tab's.
    void hold(id, false)
    tab = id
  }
  storeId(tab)
}

/** Releases this page's lock, then claims again: a lock still held would refuse its own holder. */
async function reclaim(previous: () => string | null): Promise<void> {
  tab = null
  const released = release ? holding : null
  release?.()
  release = null
  holding = null
  await released
  await claim(previous())
}

/** A page restored from the back/forward cache may find its id taken by the page that came after it. */
function onPageShow(event: PageTransitionEvent): void {
  const previous = tab
  if (event.persisted && previous !== null) void reclaim(() => previous)
}

/** Claims this tab's id. Call once, before the first render. */
export function claimTab(): Promise<void> {
  if (!watching && typeof window !== 'undefined') {
    watching = true
    window.addEventListener('pageshow', onPageShow)
  }
  return reclaim(storedId)
}

/** The claimed id; written back when a sign-out removed it, so a reload after signing in again still finds its drafts. */
function tabId(): string | null {
  if (tab !== null && storedId() === null) storeId(tab)
  return tab
}

function store(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}

/** The tab ids of every draft of `base`, '' for the bare key (a draft kept before tabs were told apart). */
function draftTabs(base: string): string[] {
  const local = store()
  if (!local) return []
  const found: string[] = []
  for (let index = 0; index < local.length; index += 1) {
    const key = local.key(index)
    if (key === base) found.push('')
    else if (key?.startsWith(`${base}:`) && !key.slice(base.length + 1).includes(':')) found.push(key.slice(base.length + 1))
  }
  return found
}

const keyOf = (base: string, of: string) => (of === '' ? base : `${base}:${of}`)

/** The ids of the tabs that are open, or null when the browser cannot say. */
async function openTabs(): Promise<Set<string> | null> {
  try {
    const state = await navigator.locks?.query()
    if (!state) return null
    return new Set((state.held ?? []).flatMap((lock) => (lock.name?.startsWith(LOCK_PREFIX) ? [lock.name.slice(LOCK_PREFIX.length)] : [])))
  } catch {
    return null
  }
}

export function ownDraft(base: string): string | null {
  const me = tabId()
  if (me === null) return null
  try {
    return store()?.getItem(keyOf(base, me)) ?? null
  } catch {
    return null
  }
}

/** Returns whether storage took the write. */
export function writeOwnDraft(base: string, raw: string): boolean {
  const me = tabId()
  if (me === null) return false
  try {
    const local = store()
    if (!local) return false
    local.setItem(keyOf(base, me), raw)
    return true
  } catch {
    return false
  }
}

/** This tab's draft is emptied or discarded. The original of a copied draft stays: its tab may be open. */
export function clearOwnDraft(base: string): void {
  const me = tabId()
  if (me !== null) clearDraftOf(base, me)
}

/** This tab's draft is saved: an original it was copied from goes too, unless it changed since. */
export function settleOwnDraft(base: string): void {
  const me = tabId()
  if (me === null) return
  try {
    const local = store()
    const record = local?.getItem(SOURCE_PREFIX + keyOf(base, me))
    if (local && record) {
      const source = JSON.parse(record) as { key: string; raw: string }
      if (local.getItem(source.key) === source.raw) local.removeItem(source.key)
    }
  } catch {
    // Left where it is: it is offered again, which loses nothing.
  }
  clearDraftOf(base, me)
}

/** Removes the draft of one tab: the person chose to discard that draft. */
export function clearDraftOf(base: string, of: string): void {
  try {
    store()?.removeItem(keyOf(base, of))
    store()?.removeItem(SOURCE_PREFIX + keyOf(base, of))
  } catch {
    // A refused storage holds nothing to remove.
  }
}

/**
 * Runs `work` while this tab alone may change the draft at `key`, telling it whether the tab that wrote it is known to
 * be closed. Without Web Locks, or when a request fails, `work` runs with false: it must not remove anything.
 */
export async function withAdoption<T>(key: string, of: string, work: (closed: boolean) => T): Promise<T> {
  let ran: { value: T } | null = null
  try {
    if (navigator.locks) {
      await navigator.locks.request(ADOPT_PREFIX + key, async () => {
        const open = of === '' ? new Set<string>() : await openTabs()
        if (open?.has(of)) return
        ran = { value: work(open !== null) }
      })
      // A tab that turned out to be open leaves nothing to do.
      return ran ? (ran as { value: T }).value : (undefined as T)
    }
  } catch (error) {
    if (ran) throw error
  }
  return work(of === '')
}

export type FoundDraft = {
  /** The draft to offer: this tab's own, else the newest of a closed tab; null when there is none. */
  raw: string | null
  /** Whose draft `raw` is (this tab's id when it is its own, '' for an old shared one); null with no draft. */
  tab: string | null
  /** Drafts of closed tabs left besides the one offered. */
  others: number
  /** Drafts of tabs that are still open (they stay with those tabs). */
  elsewhere: number
}

/** Which draft of `base` this tab would continue (see the rule above). `savedAt` orders drafts, newest first. */
export async function findDraft(base: string, savedAt: (raw: string) => number, { bare = true } = {}): Promise<FoundDraft> {
  const me = tabId()
  if (me === null) return { raw: null, tab: null, others: 0, elsewhere: 0 }
  const open = await openTabs()
  const local = store()
  let own: string | null = null
  let elsewhere = 0
  const closed: Array<{ tab: string; raw: string; at: number }> = []
  for (const of of draftTabs(base)) {
    if (of === '' && !bare) continue
    const raw = local?.getItem(keyOf(base, of)) ?? null
    if (raw === null) continue
    if (of === me) own = raw
    else if (of !== '' && open?.has(of)) elsewhere += 1
    else {
      let at = 0
      try {
        at = savedAt(raw)
      } catch {
        // An unreadable draft sorts last; the caller decides what to do with it.
      }
      closed.push({ tab: of, raw, at: Number.isFinite(at) ? at : 0 })
    }
  }
  if (own !== null) return { raw: own, tab: me, others: closed.length, elsewhere }
  closed.sort((left, right) => right.at - left.at)
  const first = closed[0]
  return first ? { raw: first.raw, tab: first.tab, others: closed.length - 1, elsewhere } : { raw: null, tab: null, others: 0, elsewhere }
}

type Take = {
  /** Marks a copy as one. */
  asCopy?: (raw: string) => string
  /** Asked in the step that writes: false leaves everything as it is (something was typed here meanwhile). */
  onlyIf?: () => boolean
  /**
   * Run in the same step as the write, so that nothing typed afterwards can go over what was taken unseen. `raw` is
   * the value that moved, which may be newer than the one that was offered: that is what has to be shown.
   */
  onTaken?: (raw: string) => void
}

/**
 * This tab continues the draft another tab left. It moves under this tab's key when that tab is known to be closed, so
 * only one tab gets it; otherwise it is copied. False when nothing was taken: the tab is open again, the draft is gone,
 * this tab already has one of its own, `onlyIf` said no, or storage refused the write.
 */
export async function takeDraft(base: string, of: string, { asCopy = (raw) => raw, onlyIf, onTaken }: Take = {}): Promise<boolean> {
  const me = tabId()
  if (me === null) return false
  if (of === me) return true
  const from = keyOf(base, of)
  const to = keyOf(base, me)
  let moved = ''
  const taken = await withAdoption(from, of, (closed) => {
    // No await from the read to the removal: what is removed is what was written here.
    try {
      const local = store()
      const raw = local?.getItem(from)
      if (!local || raw == null || local.getItem(to) !== null || onlyIf?.() === false) return false
      moved = raw
      if (closed) {
        local.setItem(to, raw)
        local.removeItem(from)
        local.removeItem(SOURCE_PREFIX + from)
      } else {
        local.removeItem(SOURCE_PREFIX + to)
        // The copy first: a record without its copy would let a later save remove an original never taken.
        local.setItem(to, asCopy(raw))
        try {
          local.setItem(SOURCE_PREFIX + to, JSON.stringify({ key: from, raw }))
        } catch {
          // Without the record the original stays, and is offered again.
        }
      }
    } catch {
      return false
    }
    onTaken?.(moved)
    return true
  })
  return taken === true
}

/**
 * The person discards a draft that was offered and not taken. Only the value they were shown is removed, and not from
 * a tab known to be open; false when nothing was removed.
 */
export async function discardOffered(base: string, of: string, raw: string): Promise<boolean> {
  const key = keyOf(base, of)
  const removeShown = () => {
    if (store()?.getItem(key) !== raw) return false
    clearDraftOf(base, of)
    return true
  }
  if (of === tabId()) return removeShown()
  return await withAdoption(key, of, removeShown) === true
}

/**
 * Removes a draft that is too old or unreadable to offer: only that one key, only while it still holds what was found
 * (`raw`), and another tab's only when that tab is known to be closed.
 */
export async function dropDraft(base: string, of: string, raw: string): Promise<void> {
  const key = keyOf(base, of)
  const removeFound = () => {
    if (store()?.getItem(key) === raw) clearDraftOf(base, of)
  }
  if (of === tabId()) removeFound()
  else await withAdoption(key, of, (closed) => { if (closed) removeFound() })
}

/** Removes one draft by its whole key, with the record of where it was copied from. For what is too old to be kept. */
export function removeDraftKey(key: string): void {
  try {
    store()?.removeItem(key)
    store()?.removeItem(SOURCE_PREFIX + key)
  } catch {
    // A refused storage holds nothing to remove.
  }
}
