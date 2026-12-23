// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeLocks } from '../test/fakeLocks'
import { CLAIM_WAIT_MS, claimTab, clearOwnDraft, discardOffered, dropDraft, findDraft, ownDraft, settleOwnDraft, takeDraft, writeOwnDraft } from './tabDrafts'

const BASE = 'penfii.test.draft:u1:doc1'
const at = (raw: string) => (JSON.parse(raw) as { t: number }).t
const value = (text: string, t: number) => JSON.stringify({ text, t })

/** Another tab of this browser: its own id, and whether it is still open (holds its lock). */
function otherTab(id: string, text: string, t: number) {
  localStorage.setItem(`${BASE}:${id}`, value(text, t))
}

let locks = fakeLocks()
beforeEach(async () => {
  localStorage.clear()
  sessionStorage.clear()
  locks = fakeLocks()
  vi.stubGlobal('navigator', { ...navigator, locks })
  sessionStorage.setItem('penfii.tab.id', 'me')
  await claimTab()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** Another tab of this browser: this module loaded again, with its own claimed id. */
async function secondTab(id: string): Promise<typeof import('./tabDrafts')> {
  vi.resetModules()
  const other = await import('./tabDrafts')
  sessionStorage.setItem('penfii.tab.id', id)
  await other.claimTab()
  return other
}

const stored = () => Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]))

describe('drafts kept per tab (M52, SI-10)', () => {
  it('one tab clearing its draft after a save never removes another tab’s unsaved text', () => {
    writeOwnDraft(BASE, value('mine', 1))
    otherTab('tab2', 'TAB2-TEXT', 2)
    clearOwnDraft(BASE)
    expect(ownDraft(BASE)).toBeNull()
    expect(localStorage.getItem(`${BASE}:tab2`)).toBe(value('TAB2-TEXT', 2))
  })

  it('a reload of the same tab finds its own draft first, even when another is newer', async () => {
    writeOwnDraft(BASE, value('mine', 1))
    otherTab('gone', 'older tab', 5)
    expect(await findDraft(BASE, at)).toMatchObject({ raw: value('mine', 1), tab: 'me', others: 1, elsewhere: 0 })
  })

  it('takes the newest draft of a tab that is gone and tells how many others remain; a draft of an open tab stays there', async () => {
    otherTab('gone1', 'old', 1)
    otherTab('gone2', 'newest closed', 3)
    otherTab('open', 'being written', 9)
    locks.open('penfii.tab:open')
    const found = await findDraft(BASE, at)
    expect(found).toMatchObject({ raw: value('newest closed', 3), tab: 'gone2', others: 1, elsewhere: 1 })
    expect(await takeDraft(BASE, found.tab!)).toBe(true)
    expect(ownDraft(BASE)).toBe(value('newest closed', 3))
    expect(localStorage.getItem(`${BASE}:gone2`)).toBeNull()
    expect(localStorage.getItem(`${BASE}:open`)).toBe(value('being written', 9))
  })

  it('says another tab is writing when only an open tab has a draft', async () => {
    otherTab('open', 'being written', 9)
    locks.open('penfii.tab:open')
    expect(await findDraft(BASE, at)).toEqual({ raw: null, tab: null, others: 0, elsewhere: 1 })
  })

  it('reads a draft kept before tabs were told apart (the key without a tab) as one of a closed tab', async () => {
    localStorage.setItem(BASE, value('legacy', 1))
    const found = await findDraft(BASE, at)
    expect(found).toMatchObject({ raw: value('legacy', 1), tab: '' })
    await takeDraft(BASE, '')
    expect(localStorage.getItem(BASE)).toBeNull()
    expect(ownDraft(BASE)).toBe(value('legacy', 1))
  })

  it('does not mistake a longer key that only starts the same for a draft of this object', async () => {
    localStorage.setItem(`${BASE}0:tab2`, value('another doc', 1))
    expect(await findDraft(BASE, at)).toEqual({ raw: null, tab: null, others: 0, elsewhere: 0 })
  })

  it('without Web Locks every other tab counts as closed, so nothing is ever hidden', async () => {
    vi.stubGlobal('navigator', { ...navigator, locks: undefined })
    otherTab('maybe-open', 'text', 2)
    expect(await findDraft(BASE, at)).toMatchObject({ raw: value('text', 2), tab: 'maybe-open' })
  })
})

describe('the tab claims its id before the first render (PFI-245)', () => {
  it('takes a new id when another tab holds the stored one, and leaves that tab’s draft alone', async () => {
    locks.open('penfii.tab:original')
    otherTab('original', 'in the original tab', 1)
    sessionStorage.setItem('penfii.tab.id', 'original')
    await claimTab()
    const id = sessionStorage.getItem('penfii.tab.id')
    expect(id).not.toBe('original')
    expect(ownDraft(BASE)).toBeNull()
    writeOwnDraft(BASE, value('in the duplicate', 2))
    clearOwnDraft(BASE)
    expect(localStorage.getItem(`${BASE}:original`)).toBe(value('in the original tab', 1))
  })

  it('keeps the stored id across a reload, and writes nothing while the claim is unanswered', async () => {
    const claiming = claimTab()
    expect(writeOwnDraft(BASE, value('too early', 1))).toBe(false)
    expect(stored()).toEqual({})
    await claiming
    expect(writeOwnDraft(BASE, value('mine', 2))).toBe(true)
    expect(localStorage.getItem(`${BASE}:me`)).toBe(value('mine', 2))
  })

  it('opens after a second with a new id when the lock is never answered, and does not keep a late grant', async () => {
    vi.useFakeTimers()
    let grant: (lock: { name: string }) => unknown = () => undefined
    vi.stubGlobal('navigator', { ...navigator, locks: {
      ...locks,
      request: (name: string, ...rest: unknown[]) => {
        if (name !== 'penfii.tab:slow') return locks.request(name, ...rest)
        grant = rest[1] as typeof grant
        return new Promise(() => undefined)
      },
    } })
    sessionStorage.setItem('penfii.tab.id', 'slow')
    let done = false
    void claimTab().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(CLAIM_WAIT_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect(sessionStorage.getItem('penfii.tab.id')).not.toBe('slow')
    // Not held: the id would look open, and its drafts would never be offered.
    expect(grant({ name: 'penfii.tab:slow' })).toBeUndefined()
  })

  it('keeps asking for its new id when every lock is slow, so that the tab is not taken for a closed one', async () => {
    vi.useFakeTimers()
    const asked: { name: string; grant: (lock: { name: string }) => unknown }[] = []
    vi.stubGlobal('navigator', { ...navigator, locks: {
      ...locks,
      request: (name: string, ...rest: unknown[]) => {
        const work = rest[rest.length - 1] as (lock: { name: string }) => unknown
        return new Promise((resolve) => asked.push({ name, grant: (lock) => {
          const held = work(lock)
          resolve(held)
          return held
        } }))
      },
    } })
    sessionStorage.setItem('penfii.tab.id', 'slow')
    void claimTab()
    await vi.advanceTimersByTimeAsync(2_500)
    const [stored, fresh] = asked
    expect(fresh?.name).toBe(`penfii.tab:${sessionStorage.getItem('penfii.tab.id')}`)
    expect(stored!.grant({ name: stored!.name })).toBeUndefined()
    // Granted late, and held until the page goes.
    expect(fresh!.grant({ name: fresh!.name })).toBeInstanceOf(Promise)
  })

  it('asks again for a page restored from the back/forward cache, and takes a new id when refused', async () => {
    // The restored page's own lock is released first; here the page that followed holds the id.
    const restore = () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    restore()
    await vi.waitFor(() => expect(writeOwnDraft(BASE, value('same id', 1))).toBe(true))
    expect(localStorage.getItem(`${BASE}:me`)).toBe(value('same id', 1))
    vi.stubGlobal('navigator', { ...navigator, locks: { ...locks, request: (name: string, ...rest: unknown[]) => (name === 'penfii.tab:me' ? Promise.resolve((rest[1] as (lock: null) => unknown)(null)) : locks.request(name, ...rest)) } })
    restore()
    await vi.waitFor(() => expect(sessionStorage.getItem('penfii.tab.id')).not.toBe('me'))
    expect(ownDraft(BASE)).toBeNull()
  })

  it('writes the id back after a sign-out removed it, so a reload still finds what was written', async () => {
    sessionStorage.clear()
    writeOwnDraft(BASE, value('after signing in again', 1))
    await claimTab()
    expect(ownDraft(BASE)).toBe(value('after signing in again', 1))
  })
})

describe('one tab takes over a draft (PFI-245)', () => {
  it('does not take a draft whose tab opened again after it was found', async () => {
    otherTab('gone', 'text', 1)
    const found = await findDraft(BASE, at)
    locks.open('penfii.tab:gone')
    expect(await takeDraft(BASE, found.tab!)).toBe(false)
    expect(stored()).toEqual({ [`${BASE}:gone`]: value('text', 1) })
  })

  it('gives a draft to only one of two tabs that take it at once', async () => {
    const other = await secondTab('second')
    localStorage.setItem(BASE, value('shared', 1))
    const taken = await Promise.all([takeDraft(BASE, ''), other.takeDraft(BASE, '')])
    expect(taken.filter(Boolean)).toHaveLength(1)
    expect(Object.values(stored())).toEqual([value('shared', 1)])
  })

  it('does not put another draft over one this tab already has', async () => {
    otherTab('gone', 'theirs', 1)
    writeOwnDraft(BASE, value('mine', 2))
    expect(await takeDraft(BASE, 'gone')).toBe(false)
    expect(ownDraft(BASE)).toBe(value('mine', 2))
    expect(localStorage.getItem(`${BASE}:gone`)).toBe(value('theirs', 1))
  })

  for (const [name, broken] of [
    ['no Web Locks', () => undefined],
    ['a lock query that fails', () => ({ ...locks, query: () => Promise.reject(new Error('refused')) })],
  ] as const) {
    describe(`with ${name}`, () => {
      beforeEach(() => {
        vi.stubGlobal('navigator', { ...navigator, locks: broken() })
        otherTab('maybe-open', 'theirs', 1)
      })

      it('copies, and saving removes the original only while it is unchanged', async () => {
        expect(await takeDraft(BASE, 'maybe-open')).toBe(true)
        expect(ownDraft(BASE)).toBe(value('theirs', 1))
        expect(localStorage.getItem(`${BASE}:maybe-open`)).toBe(value('theirs', 1))
        settleOwnDraft(BASE)
        expect(stored()).toEqual({})
      })

      it('saving leaves an original that changed, and discarding leaves it in any case', async () => {
        await takeDraft(BASE, 'maybe-open')
        otherTab('maybe-open', 'typed on', 2)
        settleOwnDraft(BASE)
        expect(stored()).toEqual({ [`${BASE}:maybe-open`]: value('typed on', 2) })
        await takeDraft(BASE, 'maybe-open')
        clearOwnDraft(BASE)
        expect(stored()).toEqual({ [`${BASE}:maybe-open`]: value('typed on', 2) })
      })

      it('removes nothing of that tab as unusable', async () => {
        await dropDraft(BASE, 'maybe-open', value('theirs', 1))
        expect(localStorage.getItem(`${BASE}:maybe-open`)).toBe(value('theirs', 1))
      })
    })
  }
})

describe('what may be removed or moved (PFI-245)', () => {
  const offered = value('as offered', 1)

  it('discards an offered draft only while it is what was offered and its tab is not open', async () => {
    otherTab('gone', 'typed on since', 2)
    expect(await discardOffered(BASE, 'gone', offered)).toBe(false)
    localStorage.setItem(`${BASE}:gone`, offered)
    const close = locks.open('penfii.tab:gone')
    expect(await discardOffered(BASE, 'gone', offered)).toBe(false)
    expect(stored()).toEqual({ [`${BASE}:gone`]: offered })
    close()
    expect(await discardOffered(BASE, 'gone', offered)).toBe(true)
    expect(stored()).toEqual({})
  })

  it('discards the unchanged draft that was chosen when the browser cannot say which tabs are open', async () => {
    vi.stubGlobal('navigator', { ...navigator, locks: undefined })
    localStorage.setItem(`${BASE}:maybe-open`, offered)
    expect(await discardOffered(BASE, 'maybe-open', offered)).toBe(true)
    expect(stored()).toEqual({})
  })

  it('never lets a later save remove an original that was not copied', async () => {
    vi.stubGlobal('navigator', { ...navigator, locks: undefined })
    otherTab('maybe-open', 'theirs', 1)
    const set = Storage.prototype.setItem
    // Storage has room for the small record, or not, but none for the copy.
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, raw: string) {
      if (key === `${BASE}:me`) throw new Error('quota')
      set.call(this, key, raw)
    })
    expect(await takeDraft(BASE, 'maybe-open')).toBe(false)
    full.mockRestore()
    writeOwnDraft(BASE, value('something else', 2))
    settleOwnDraft(BASE)
    expect(stored()).toEqual({ [`${BASE}:maybe-open`]: value('theirs', 1) })
  })

  it('keeps a copy whose record did not fit, and leaves the original then', async () => {
    vi.stubGlobal('navigator', { ...navigator, locks: undefined })
    otherTab('maybe-open', 'theirs', 1)
    const set = Storage.prototype.setItem
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, raw: string) {
      if (key.startsWith('penfii.draftSource:')) throw new Error('quota')
      set.call(this, key, raw)
    })
    expect(await takeDraft(BASE, 'maybe-open')).toBe(true)
    full.mockRestore()
    settleOwnDraft(BASE)
    expect(stored()).toEqual({ [`${BASE}:maybe-open`]: value('theirs', 1) })
  })

  it('waits for the lock under which the draft changes hands, and reads again once it has it', async () => {
    otherTab('gone', 'text', 1)
    const close = locks.open(`penfii.adopt:${BASE}:gone`)
    let taken: boolean | null = null
    const taking = takeDraft(BASE, 'gone').then((result) => { taken = result })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(taken).toBeNull()
    expect(ownDraft(BASE)).toBeNull()
    localStorage.removeItem(`${BASE}:gone`)
    close()
    await taking
    expect(taken).toBe(false)
    expect(stored()).toEqual({})
  })
})
