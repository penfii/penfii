// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { claimTab } from '../../app/tabDrafts'
import { fakeLocks } from '../../test/fakeLocks'
import { DOC_DRAFT_SINCE_KEY, useMarkDraftSeen } from './draftExpiry'
import { sweepExpiredDocDrafts } from './draftSweep'
import { editDraftBase, findEditDraft } from './editDraft'
import { findNewDocDraft, hasOwnNewDocDraft, oldNewDocKey } from './newDocDraft'

const DAY = 24 * 60 * 60 * 1000
const START = Date.parse('2027-01-01T00:00:00Z')
const edit = (tab: string, doc = 'p1') => `${editDraftBase('u1', doc)}:${tab}`
const added = (tab: string) => `penfii.doc.newDraft.v1:u1:w:${tab}`
const draft = (savedAt: number, extra: object = {}) =>
  JSON.stringify({ v: 2, markdown: 'text', title: 't', baseRevision: 1, restoredFrom: null, staleRestricted: 0, savedAt, ...extra })
const kept = (key: string) => localStorage.getItem(key) !== null
/** The clock is set, not run: only `Date` is faked, so the locks and promises go on as they are. */
const on = (day: number) => vi.setSystemTime(START + day * DAY)

let locks = fakeLocks()
beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  on(0)
  locks = fakeLocks()
  vi.stubGlobal('navigator', { ...navigator, locks })
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('how long a Doc draft is kept (PFI-307)', () => {
  it('counts 14 days from the first start for a draft that was already old, also one with no time or unreadable', async () => {
    localStorage.setItem(edit('gone'), draft(START - 100 * DAY))
    localStorage.setItem(added('gone'), draft(0))
    localStorage.setItem(edit('gone', 'broken'), '{')
    await sweepExpiredDocDrafts()
    on(14)
    await sweepExpiredDocDrafts()
    expect([edit('gone'), added('gone'), edit('gone', 'broken')].map(kept)).toEqual([true, true, true])
    on(14.01)
    await sweepExpiredDocDrafts()
    expect([edit('gone'), added('gone'), edit('gone', 'broken')].map(kept)).toEqual([false, false, false])
  })

  it('removes at the start a draft of a page that is never opened again, and keeps a newer one', async () => {
    await sweepExpiredDocDrafts()
    localStorage.setItem(edit('gone', 'never'), draft(START))
    localStorage.setItem(edit('gone', 'later'), draft(START + 5 * DAY))
    localStorage.setItem(oldNewDocKey('u1', 'w'), draft(START))
    localStorage.setItem('penfii.doc.newAttempt.v1:u1:w', '{"key":"k","request":"the text"}')
    on(15)
    await sweepExpiredDocDrafts()
    expect(kept(edit('gone', 'never'))).toBe(false)
    expect(kept(edit('gone', 'later'))).toBe(true)
    // The request of a v0.7.1 draft holds its text too.
    expect(kept(oldNewDocKey('u1', 'w'))).toBe(false)
    expect(kept('penfii.doc.newAttempt.v1:u1:w')).toBe(false)
  })

  it('does not offer an expired draft, its own or a closed tab\'s', async () => {
    await sweepExpiredDocDrafts()
    localStorage.setItem(edit('me'), draft(START))
    localStorage.setItem(edit('gone'), draft(START))
    localStorage.setItem(added('me'), draft(START))
    on(15)
    expect(hasOwnNewDocDraft('u1', 'w')).toBe(false)
    expect(await findEditDraft('u1', 'p1')).toMatchObject({ draft: null, others: 0 })
    expect(await findNewDocDraft('u1', 'w')).toBeNull()
    expect([edit('me'), edit('gone'), added('me')].map(kept)).toEqual([false, false, false])
  })

  it('keeps the drafts of tabs that are open, and removes no other tab\'s where the browser has no locks', async () => {
    await sweepExpiredDocDrafts()
    localStorage.setItem(edit('open'), draft(START))
    const close = locks.open('penfii.tab:open')
    on(30)
    await sweepExpiredDocDrafts()
    expect(kept(edit('open'))).toBe(true)
    close()
    vi.stubGlobal('navigator', { ...navigator, locks: undefined })
    await sweepExpiredDocDrafts()
    expect(kept(edit('open'))).toBe(true)
  })

  it('keeps the draft of an editor that was open for 30 days and then reloaded', async () => {
    await sweepExpiredDocDrafts()
    localStorage.setItem(edit('me'), draft(START))
    const editor = renderHook(() => useMarkDraftSeen(editDraftBase('u1', 'p1')))
    on(30)
    window.dispatchEvent(new Event('pagehide'))
    editor.unmount()
    await sweepExpiredDocDrafts()
    const found = await findEditDraft('u1', 'p1')
    // The time of the last change is what the page shows, and it stays.
    expect(found.draft).toMatchObject({ markdown: 'text', savedAt: START })
  })

  it('notes it too when the page is only hidden', async () => {
    localStorage.setItem(edit('me'), draft(START))
    renderHook(() => useMarkDraftSeen(editDraftBase('u1', 'p1')))
    on(3)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(JSON.parse(localStorage.getItem(edit('me')) ?? '{}')).toMatchObject({ savedAt: START, seenAt: START + 3 * DAY })
  })

  it('removes nothing when the first start cannot be kept, or the clock was set back', async () => {
    localStorage.setItem(edit('gone'), draft(START - 100 * DAY))
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full') })
    on(30)
    await sweepExpiredDocDrafts()
    expect(kept(edit('gone'))).toBe(true)
    write.mockRestore()
    await sweepExpiredDocDrafts()
    on(-30)
    await sweepExpiredDocDrafts()
    expect(kept(edit('gone'))).toBe(true)
    expect(localStorage.getItem(DOC_DRAFT_SINCE_KEY)).toBe(String(START - 30 * DAY))
  })
})
