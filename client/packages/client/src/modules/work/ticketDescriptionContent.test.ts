import { describe, expect, it } from 'vitest'
import { BlockNoteEditor } from '@blocknote/core'
import { descriptionText } from './ticketModel'
import { asDocContent, docContentSignature, docContentText, textToDocContent, ticketDescriptionToDocContent, trimmedDocContent } from './ticketDescriptionContent'
import { docSchema } from '../docs/schema'
import { toBlocks, toContent } from '../docs/draftModel'

describe('Ticket description conversion to the Docs BlockNote model', () => {
  it('keeps current Docs DocContent unchanged', () => {
    const content = { schema: 'penfii.doc', version: 1, blocks: [{ type: 'paragraph', props: {}, content: [{ type: 'text', text: 'current', styles: {} }], children: [] }] }
    expect(ticketDescriptionToDocContent(content)).toBe(content)
  })

  it('converts legacy paragraphs, headings, code and inline marks into the Docs schema', () => {
    const content = ticketDescriptionToDocContent({ type: 'doc', content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Heading', marks: [{ type: 'bold' }] }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'line one' }, { type: 'hardBreak' }, { type: 'text', text: 'line two' }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'echo ok' }] },
    ] })
    const editor = BlockNoteEditor.create({ schema: docSchema })
    expect(() => editor.replaceBlocks(editor.document, content.blocks as any)).not.toThrow()
    expect(content.blocks.map((block: any) => block.type)).toEqual(['heading', 'paragraph', 'codeBlock'])
    expect((content.blocks[0] as any).props.level).toBe(2)
    expect(descriptionText(content)).toContain('Heading\nline one\nline two\necho ok')
  })

  it('represents an empty legacy document as a valid blank Docs paragraph', () => {
    const content = ticketDescriptionToDocContent({ type: 'doc', content: [] })
    const editor = BlockNoteEditor.create({ schema: docSchema })
    expect(() => editor.replaceBlocks(editor.document, content.blocks as any)).not.toThrow()
    expect(content.blocks).toHaveLength(1)
  })

  it('keeps unknown legacy nodes and inline content visible instead of silently dropping them', () => {
    const content = ticketDescriptionToDocContent({ type: 'doc', content: [
      { type: 'futureWidget', attrs: { widgetId: 'widget-1' } },
      { type: 'paragraph', content: [{ type: 'futureInline', attrs: { payload: 'keep-me' } }] },
    ] })
    const text = descriptionText(content)
    expect(text).toContain('futureWidget')
    expect(text).toContain('widget-1')
    expect(text).toContain('futureInline')
    expect(text).toContain('keep-me')
    const editor = BlockNoteEditor.create({ schema: docSchema })
    expect(() => editor.replaceBlocks(editor.document, content.blocks as any)).not.toThrow()
  })

  it('keeps nested lists, later paragraphs of an item, task state, quotes and code language', () => {
    const content = ticketDescriptionToDocContent({ type: 'doc', content: [
      { type: 'bulletList', content: [
        { type: 'listItem', content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'parent' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'second paragraph' }] },
          { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'nested' }] }] }] },
        ] },
      ] },
      { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'done' }] }] }] },
      { type: 'blockquote', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'quoted', marks: [{ type: 'italic' }] }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'again' }] },
      ] },
      { type: 'codeBlock', attrs: { language: 'rust' }, content: [{ type: 'text', text: 'fn main() {}' }] },
    ] })
    const [parent, task, quote, code] = content.blocks as any[]
    expect(parent).toMatchObject({ type: 'bulletListItem', content: [{ text: 'parent' }] })
    expect(parent.children.map((child: any) => child.type)).toEqual(['paragraph', 'numberedListItem'])
    expect(parent.children[1].content[0].text).toBe('nested')
    expect(task).toMatchObject({ type: 'checkListItem', props: { checked: true } })
    expect(quote.content).toEqual([
      { type: 'text', text: 'quoted', styles: { italic: true } },
      { type: 'text', text: '\n', styles: {} },
      { type: 'text', text: 'again', styles: {} },
    ])
    expect(code).toMatchObject({ type: 'codeBlock', props: { language: 'rust' }, content: [{ text: 'fn main() {}' }] })
    const editor = BlockNoteEditor.create({ schema: docSchema })
    expect(() => editor.replaceBlocks(editor.document, content.blocks as any)).not.toThrow()
  })

  it('turns only safe link marks into links and keeps invalid mentions and references as text', () => {
    const userId = '7ae37e8a-8ce0-4ccb-9aed-4a870e9d9155'
    const content = ticketDescriptionToDocContent({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: 'site', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
      { type: 'text', text: 'script', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
      { type: 'mention', attrs: { userId } },
      { type: 'mention', attrs: { userId: 'not-an-id' } },
      { type: 'reference', attrs: { kind: 'USER', id: userId } },
    ] }] })
    const inline = (content.blocks[0] as any).content
    expect(inline[0]).toEqual({ type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'site', styles: {} }] })
    expect(inline[1]).toEqual({ type: 'text', text: 'script', styles: {} })
    expect(inline[2]).toEqual({ type: 'mention', props: { userId } })
    expect(inline[3].text).toContain('not-an-id')
    expect(inline[4].text).toContain('USER')
  })
})

describe('a new Ticket\'s description in the Docs model', () => {
  const paragraph = (text: string, id?: string) => ({ ...(id ? { id } : {}), type: 'paragraph', props: {}, content: text ? [{ type: 'text', text, styles: {} }] : [], children: [] })

  it('turns plain text (an older draft, a chat message) into one paragraph per line', () => {
    const content = textToDocContent('first\n\nthird\n  ')
    expect(content.blocks).toEqual([paragraph('first'), paragraph(''), paragraph('third')])
    expect(docContentText(content)).toBe('first\nthird')
    expect(textToDocContent('').blocks).toEqual([paragraph('')])
  })

  it('sends nothing for an empty description and drops the blank paragraphs the editor keeps at the end', () => {
    expect(trimmedDocContent(textToDocContent(''))).toBeNull()
    expect(trimmedDocContent({ schema: 'penfii.doc', version: 1, blocks: [paragraph(' '), paragraph('')] })).toBeNull()
    const divider = { type: 'divider', props: {}, content: [], children: [] }
    expect(trimmedDocContent({ schema: 'penfii.doc', version: 1, blocks: [paragraph(''), divider, paragraph('')] })?.blocks).toEqual([paragraph(''), divider])
  })

  it('compares descriptions without the editor\'s block ids and trailing blank lines, but with references', () => {
    const reference = (id: string) => ({ type: 'paragraph', props: {}, content: [{ type: 'reference', props: { kind: 'TICKET', id } }], children: [] })
    const doc = (...blocks: unknown[]) => ({ schema: 'penfii.doc' as const, version: 1 as const, blocks })
    expect(docContentSignature(doc(paragraph('a', 'b1'), paragraph('', 'b2')))).toBe(docContentSignature(doc(paragraph('a'))))
    expect(docContentSignature(doc(paragraph('', 'x')))).toBe('')
    expect(docContentSignature(doc(reference('11111111-1111-4111-8111-111111111111')))).not.toBe(docContentSignature(doc(reference('22222222-2222-4222-8222-222222222222'))))
    expect(docContentSignature(doc({ type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'a', styles: {} }], children: [] }))).not.toBe(docContentSignature(doc(paragraph('a'))))
  })

  it('gives the editor\'s own copy of plain text the same signature, though the editor adds default props', () => {
    const plain = textToDocContent('From chat\nsecond line')
    const editor = BlockNoteEditor.create({ schema: docSchema, initialContent: toBlocks(plain) as never })
    const fromEditor = toContent(editor.document)
    // The editor writes textColor, backgroundColor and textAlignment on every block, and an id.
    expect(JSON.stringify(fromEditor.blocks)).toContain('"textAlignment":"left"')
    expect(docContentSignature(fromEditor)).toBe(docContentSignature(plain))
    // A prop changed away from its default is still an edit.
    const centred = { ...fromEditor, blocks: [{ ...(fromEditor.blocks[0] as object), props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'center' } }, ...fromEditor.blocks.slice(1)] }
    expect(docContentSignature(centred)).not.toBe(docContentSignature(plain))
  })

  it('accepts only the Docs model\'s shape from storage', () => {
    expect(asDocContent({ schema: 'penfii.doc', version: 1, blocks: [] })).not.toBeNull()
    expect(asDocContent({ schema: 'penfii.doc', version: 2, blocks: [] })).toBeNull()
    expect(asDocContent({ type: 'doc', content: [] })).toBeNull()
    expect(asDocContent('text')).toBeNull()
    expect(asDocContent(null)).toBeNull()
  })
})
