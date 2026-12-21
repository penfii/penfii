import { describe, expect, it } from 'vitest'
import { claimOnce, createSection, deleteSection, moveConversation, parseSections, pruneSections, reorderSections, visibleSlice } from './chatGroups'

describe('chat sections', () => {
  it('ignores a broken save and keeps one place per conversation', () => {
    expect(parseSections('nope')).toEqual({ sections: [] })
    expect(parseSections(JSON.stringify({ sections: [{ id: 'a', name: 'Design', conversationIds: ['c1', 'c1', 3] }] })).sections[0]).toEqual({
      id: 'a',
      name: 'Design',
      conversationIds: ['c1'],
    })
    const doubled = claimOnce({
      sections: [
        { id: 'a', name: 'A', conversationIds: ['c1'] },
        { id: 'b', name: 'B', conversationIds: ['c1', 'c2'] },
      ],
    })
    expect(doubled.sections[1]?.conversationIds).toEqual(['c2'])
  })

  it('moves a conversation into one section and sends it home when the section is removed', () => {
    const created = createSection({ sections: [] }, '  Design  ')
    const id = created.sections[0]?.id ?? ''
    const moved = moveConversation(created, 'c1', id)
    expect(moved.sections[0]?.conversationIds).toEqual(['c1'])
    const shifted = moveConversation(moved, 'c1', id, 0)
    expect(shifted.sections[0]?.conversationIds).toEqual(['c1'])
    const home = moveConversation(moved, 'c1', null)
    expect(home.sections[0]?.conversationIds).toEqual([])
    expect(deleteSection(moved, id).sections).toEqual([])
  })

  it('reorders sections and drops conversations that no longer exist', () => {
    const layout = {
      sections: [
        { id: 'a', name: 'A', conversationIds: ['gone', 'c1'] },
        { id: 'b', name: 'B', conversationIds: ['c2'] },
      ],
    }
    expect(reorderSections(layout, 'b', 'a').sections.map((section) => section.id)).toEqual(['b', 'a'])
    expect(pruneSections(layout, new Set(['c1', 'c2'])).sections[0]?.conversationIds).toEqual(['c1'])
  })

  it('keeps unread rows visible when the rest is folded', () => {
    const items = Array.from({ length: 12 }, (_, index) => index)
    const folded = visibleSlice(items, false, (item) => item === 11)
    expect(folded.shown[0]).toBe(11)
    expect(folded.shown).toHaveLength(10)
    expect(folded.more).toBe(2)
    expect(visibleSlice(items, true, () => false).more).toBe(0)
  })

  it('keeps the open row in a folded list: shown after the rest, and not counted among what is hidden', () => {
    const items = Array.from({ length: 30 }, (_, index) => index)
    const open = visibleSlice(items, false, () => false, 10, (item) => item === 22)
    expect(open.shown).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(open.pinned).toBe(22)
    expect(open.more).toBe(19)
    // Among the shown rows already, or no row open: nothing is pinned and everything hidden is counted.
    expect(visibleSlice(items, false, () => false, 10, (item) => item === 3)).toEqual({ shown: items.slice(0, 10), more: 20, pinned: null })
    expect(visibleSlice(items, false, () => false, 10, () => false).more).toBe(20)
    // An unread row past the limit is shown, and the open one after it is pinned.
    const unread = visibleSlice(items, false, (item) => item >= 25, 10, (item) => item === 22)
    expect(unread.shown.slice(0, 5)).toEqual([25, 26, 27, 28, 29])
    expect(unread.pinned).toBe(22)
    // Unfolded, or short: the list is whole and nothing is pinned.
    expect(visibleSlice(items, true, () => false, 10, (item) => item === 22)).toMatchObject({ more: 0, pinned: null })
    expect(visibleSlice(items.slice(0, 8), false, () => false, 10, (item) => item === 7).pinned).toBeNull()
  })
})
