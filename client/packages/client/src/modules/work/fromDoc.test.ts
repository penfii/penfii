import { describe, expect, it } from 'vitest'
import { deriveFromSelection, holdsDerived, selectionToQuote, sourceLink, withDerived, withoutDerived } from './fromDoc'

describe('a Ticket made from a Doc selection (PFI-105)', () => {
  it('quotes the selection as the person sees it, with nothing in it turned into Markdown', () => {
    expect(selectionToQuote('# not a heading\n- not a list\n\n[a](b) *x* <i>')).toBe('> \\# not a heading\n> \\- not a list\n>\n> \\[a\\](b) \\*x\\* \\<i\\>')
    expect(selectionToQuote('  two   words \r\n next ')).toBe('> two words\n> next')
  })

  it('links the page by a Doc reference and a comment by the page address with its id', () => {
    expect(sourceLink({ workspaceId: 'w1', docId: 'd1', docTitle: 'Minutes [1]' })).toBe('[Minutes \\[1\\]](penfii:doc/d1)')
    expect(sourceLink({ workspaceId: 'w1', docId: 'd1', commentId: 'c1', docTitle: 'Minutes' })).toBe('[Minutes](/w/w1/docs?doc=d1&comment=c1)')
  })

  it('takes the first line as the title, shortened', () => {
    const derived = deriveFromSelection(`${'a'.repeat(200)}\nsecond`, '[D](penfii:doc/d1)')
    expect(derived.title).toHaveLength(120)
    expect(derived.title.endsWith('…')).toBe(true)
    expect(derived.block.endsWith('\n\n[D](penfii:doc/d1)')).toBe(true)
  })

  it('puts the derived part beside what was typed and takes exactly it out again', () => {
    const derived = deriveFromSelection('Buy milk', '[D](penfii:doc/d1)')
    const typed = { title: '', descriptionMd: 'my own note' }
    const withIt = withDerived(typed, derived)
    expect(withIt.title).toBe('Buy milk')
    expect(withIt.descriptionMd).toBe(`my own note\n\n${derived.block}`)
    expect(holdsDerived(withIt, derived)).toBe(true)
    expect(withoutDerived(withIt, derived)).toEqual({ title: '', descriptionMd: 'my own note' })
    // A title the person typed is kept, and so is a description edited around the block.
    const edited = { title: 'Own title', descriptionMd: `intro\n\n${derived.block}\n\noutro` }
    expect(withDerived(edited, derived).title).toBe('Own title')
    expect(withoutDerived(edited, derived)).toEqual({ title: 'Own title', descriptionMd: 'intro\n\noutro' })
    expect(holdsDerived({ title: 'Own title', descriptionMd: 'free' }, derived)).toBe(false)
  })

  it('does not put the block in twice', () => {
    const derived = deriveFromSelection('Buy milk', '[D](penfii:doc/d1)')
    const once = withDerived({ title: '', descriptionMd: '' }, derived)
    expect(withDerived(once, derived).descriptionMd).toBe(once.descriptionMd)
  })
})
