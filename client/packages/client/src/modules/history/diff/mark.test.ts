import { describe, expect, it } from 'vitest'
import { rehypeMarkCells, rehypeMarkWords, type MarkSide } from './mark'

type Node = { type: string; tagName?: string; value?: string; children?: Node[]; properties?: Record<string, unknown> }
const el = (tagName: string, ...children: (Node | string)[]): Node => ({ type: 'element', tagName, properties: {}, children: children.map((child) => (typeof child === 'string' ? { type: 'text', value: child } : child)) })
const html = (node: Node): string => (node.type === 'text' ? node.value! : `<${node.tagName}>${node.children!.map(html).join('')}</${node.tagName}>`)
const marked = (tree: Node, other: string, side: MarkSide) => { rehypeMarkWords({ other, side })(tree); return html(tree) }

describe('marks on the drawn tree', () => {
  it('puts what is gone in front of what came, across formatting', () => {
    expect(marked(el('p', 'call within ', el('strong', 'five'), ' minutes'), 'call within ten minutes', 'both'))
      .toBe('<p>call within <strong><del>ten</del> <ins>five</ins></strong> minutes</p>')
  })

  it('marks each side alone', () => {
    expect(marked(el('p', 'call within ten minutes'), 'call within five minutes', 'old')).toBe('<p>call within <del>ten</del> minutes</p>')
    expect(marked(el('p', 'call within five minutes'), 'call within ten minutes', 'new')).toBe('<p>call within <ins>five</ins> minutes</p>')
  })

  it('keeps words gone from the end', () => {
    expect(marked(el('p', 'keep this'), 'keep this and that', 'both')).toBe('<p>keep this <del>and that</del></p>')
  })

  it('marks only the changed cells of a table, and shows a removed row', () => {
    const table = el('table', el('tr', el('td', 'one'), el('td', 'card declined')), el('tr', el('td', 'three'), el('td', 'same')))
    rehypeMarkCells({ cells: [['one', 'payment failed'], ['two', 'gone'], ['three', 'same']], side: 'both' })(table)
    expect(html(table)).toBe('<table><tr><td>one</td><td><del>payment failed</del> <ins>card declined</ins></td></tr><tr><td><del>two</del></td><td><del>gone</del></td></tr><tr><td>three</td><td>same</td></tr></table>')
  })
})
