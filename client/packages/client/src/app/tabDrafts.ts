/**
 * Unsaved text kept in this browser, one draft per tab (M52, SI-10). Two tabs writing the same thing keep two drafts,
 * so one tab's save or post never removes the other tab's text. A tab keeps its id in sessionStorage (it survives a
 * reload of that tab) and holds a Web Lock for as long as it is open, so another tab can tell a draft that is still
 * being written from one whose tab is gone.
 *
 * The rule when something is opened for writing: the tab's own draft first; otherwise the newest draft of a closed
 * tab, which this tab takes over; the rest stay where they are and are counted, so they can be offered next time.
 * Keys are `<base>:<tab>`; the bare `<base>` is a draft kept before tabs were told apart and counts as a closed tab's.
 * Every key starts with `penfii.`, so the sign-out boundary removes them with the rest of the person's state.
 */

const TAB_KEY = 'penfii.tab.id'
const LOCK_PREFIX = 'penfii.tab:'

/** Used when sessionStorage is refused: one id for the life of this page. */
let fallbackTab: string | null = null
const lockedTabs = new Set<string>()

function newId(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
}

/** This tab's id, made once per tab (sessionStorage outlives a reload), and the lock that says the tab is open. */
function tabId(): string {
  let tab: string
  try {
    tab = sessionStorage.getItem(TAB_KEY) ?? ''
    if (!tab) {
      tab = newId()
      sessionStorage.setItem(TAB_KEY, tab)
    }
  } catch {
    fallbackTab ??= newId()
    tab = fallbackTab
  }
  if (!lockedTabs.has(tab)) {
    lockedTabs.add(tab)
    try {
      // Held until the tab closes: the callback's promise never settles.
      void navigator.locks?.request(LOCK_PREFIX + tab, () => new Promise<void>(() => undefined)).catch(() => undefined)
    } catch {
      // Without Web Locks every other tab counts as closed (nothing is hidden, see `openTabs`).
    }
  }
  return tab
}

function store(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}

/** The tab ids of every draft of `base`, '' for a draft kept before tabs were told apart. */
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

async function openTabs(): Promise<Set<string>> {
  try {
    const state = await navigator.locks?.query()
    return new Set((state?.held ?? []).flatMap((lock) => (lock.name?.startsWith(LOCK_PREFIX) ? [lock.name.slice(LOCK_PREFIX.length)] : [])))
  } catch {
    return new Set()
  }
}

export function ownDraft(base: string): string | null {
  try {
    return store()?.getItem(keyOf(base, tabId())) ?? null
  } catch {
    return null
  }
}

/** Returns whether storage took the write. */
export function writeOwnDraft(base: string, raw: string): boolean {
  try {
    const local = store()
    if (!local) return false
    local.setItem(keyOf(base, tabId()), raw)
    return true
  } catch {
    return false
  }
}

export function clearOwnDraft(base: string): void {
  clearDraftOf(base, tabId())
}

/** Removes the draft of one tab: the person chose to discard that draft. */
export function clearDraftOf(base: string, of: string): void {
  try {
    store()?.removeItem(keyOf(base, of))
  } catch {
    // A refused storage holds nothing to remove.
  }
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
export async function findDraft(base: string, savedAt: (raw: string) => number): Promise<FoundDraft> {
  const me = tabId()
  const open = await openTabs()
  const local = store()
  let own: string | null = null
  let elsewhere = 0
  const closed: Array<{ tab: string; raw: string; at: number }> = []
  for (const of of draftTabs(base)) {
    const raw = local?.getItem(keyOf(base, of)) ?? null
    if (raw === null) continue
    if (of === me) own = raw
    else if (of !== '' && open.has(of)) elsewhere += 1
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

/** This tab continues the draft of a closed tab: it moves under this tab's key. */
export function takeDraft(base: string, of: string): void {
  const me = tabId()
  if (of === me) return
  try {
    const local = store()
    const raw = local?.getItem(keyOf(base, of))
    if (!local || raw == null) return
    local.setItem(keyOf(base, me), raw)
    local.removeItem(keyOf(base, of))
  } catch {
    // Left where it was: it is offered again next time.
  }
}
