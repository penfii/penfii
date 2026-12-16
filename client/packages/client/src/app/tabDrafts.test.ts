// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearOwnDraft, findDraft, ownDraft, takeDraft, writeOwnDraft } from './tabDrafts'

const BASE = 'penfii.test.draft:u1:doc1'
const at = (raw: string) => (JSON.parse(raw) as { t: number }).t
const value = (text: string, t: number) => JSON.stringify({ text, t })

/** Another tab of this browser: its own id, and whether it is still open (holds its lock). */
function otherTab(id: string, text: string, t: number) {
  localStorage.setItem(`${BASE}:${id}`, value(text, t))
}

let held: string[] = []
beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  held = []
  sessionStorage.setItem('penfii.tab.id', 'me')
  vi.stubGlobal('navigator', { ...navigator, locks: { request: vi.fn(() => new Promise(() => undefined)), query: vi.fn(async () => ({ held: held.map((name) => ({ name })) })) } })
})
afterEach(() => vi.unstubAllGlobals())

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
    held = ['penfii.tab:open']
    const found = await findDraft(BASE, at)
    expect(found).toMatchObject({ raw: value('newest closed', 3), tab: 'gone2', others: 1, elsewhere: 1 })
    takeDraft(BASE, found.tab!)
    expect(ownDraft(BASE)).toBe(value('newest closed', 3))
    expect(localStorage.getItem(`${BASE}:gone2`)).toBeNull()
    expect(localStorage.getItem(`${BASE}:open`)).toBe(value('being written', 9))
  })

  it('says another tab is writing when only an open tab has a draft', async () => {
    otherTab('open', 'being written', 9)
    held = ['penfii.tab:open']
    expect(await findDraft(BASE, at)).toEqual({ raw: null, tab: null, others: 0, elsewhere: 1 })
  })

  it('reads a draft kept before tabs were told apart (the key without a tab) as one of a closed tab', async () => {
    localStorage.setItem(BASE, value('legacy', 1))
    const found = await findDraft(BASE, at)
    expect(found).toMatchObject({ raw: value('legacy', 1), tab: '' })
    takeDraft(BASE, '')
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
