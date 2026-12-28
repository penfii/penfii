import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { placeInView, showPlace } from './docPlace'
import { DocPlaceField } from './DocPlaceField'
import { MarkdownView } from '../../markdown'
import { I18nProvider } from '../../i18n/I18nProvider'

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: vi.fn(() => Promise.resolve(true)), render: vi.fn(() => Promise.resolve({ svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' })) } }))
afterEach(cleanup)

const source = '# Title\n\nfirst line\nsecond line\nthird line\nfourth line\n\n[r]: https://example.com\n\n- a\n- b\n'

/** Draws each top-level element of a rendered body 100px below the last (or at the given boxes), like a page scrolled by `offset`. */
function lay(body: Element, boxes?: Array<[number, number]>, offset = { value: 0 }) {
  ;[...body.children].forEach((child, index) => {
    const [top, height] = boxes?.[index] ?? [index * 100, 80]
    child.getBoundingClientRect = () => ({ top: top - offset.value, bottom: top - offset.value + height, height, left: 0, right: 0, width: 0, x: 0, y: top - offset.value, toJSON: () => ({}) })
  })
  return body
}

function drawn(text: string): HTMLElement {
  const { container } = render(<I18nProvider><MarkdownView source={text} context="document" /></I18nProvider>)
  return container.querySelector('.md-body')!
}

describe('a place in a Doc', () => {
  it('finds the line being read inside the block at the top of the window', () => {
    // The paragraph of four lines is drawn from 100 to 180; the reading line at 150 is past half of it: the third line.
    const body = lay(drawn(source), [[40, 40], [100, 80], [200, 40]])
    const place = placeInView(body, source, 150)
    expect(source.slice(place!.offset).startsWith('third line')).toBe(true)
    expect(place!.y).toBe(150)
  })

  it('scrolls so that the text of an offset is drawn at the asked height, the end of a block included', () => {
    const offset = { value: 0 }
    const scroller = { scrollTop: 0 } as unknown as Element
    const body = lay(drawn(source), [[40, 40], [100, 80], [200, 40]], offset)
    // The end of "first line … fourth line" belongs to that paragraph, not to the list after it.
    const end = source.indexOf('fourth line') + 'fourth line'.length
    expect(showPlace(body, source, end, 60, scroller)).toBe(true)
    expect(scroller.scrollTop).toBe(100 + 0.75 * 80 - 60)
  })

  it('starts at the top of a text that was not scrolled, unless its end is in view as well', () => {
    const long = lay(drawn(source), [[90, 40], [150, 80], [window.innerHeight + 5000, 40]])
    expect(placeInView(long, source, 60)).toEqual({ offset: 0, y: 90 })
    const short = lay(drawn(source), [[90, 40], [150, 80], [300, 40]])
    expect(placeInView(short, source, 60)).toBeNull()
  })

  it('maps nothing in a body the renderer did not mark', () => {
    const plain = document.createElement('div')
    plain.append(document.createElement('p'))
    expect(placeInView(lay(plain), source, 5)).toBeNull()
  })

  // CC-12b: a block drawn as something else than one element (an HTML block, a comment, footnotes, a definition, a
  // diagram) must not make Edit or Preview fall to the end of the Doc.
  const sections = (count: number) => Array.from({ length: count }, (_, i) => `## Section ${i + 1}\n\nText of section ${i + 1}.`)
  const extras: Record<string, string> = {
    'an HTML comment': '<!-- 메모 -->',
    'an HTML block': '<details>\n<summary>더 보기</summary>\n\n숨은 글\n\n</details>',
    'a footnote': 'A claim.[^1]\n\n[^1]: The source.',
    'a link definition': '[r]: https://example.com',
    'a restricted reference': '[#](penfii:ticket/0a1b2c3d-0000-4000-8000-00000000dead) here',
    'a Mermaid diagram': '```mermaid\ngraph TD; A-->B\n```',
  }
  for (const [name, extra] of Object.entries(extras)) {
    for (const where of ['middle', 'end'] as const) {
      it(`keeps the place with ${name} in the ${where} of a 40-section Doc (CC-12b)`, () => {
        const parts = sections(40)
        parts.splice(where === 'middle' ? 20 : 40, 0, extra)
        const text = parts.join('\n\n') + '\n'
        const body = lay(drawn(text))
        // Edit from the read view: reading "Section 30" opens the text there.
        const target = [...body.children].findIndex((child) => child.textContent === 'Section 30')
        const place = placeInView(body, text, target * 100 + 10)
        expect(text.slice(place!.offset).startsWith('## Section 30')).toBe(true)
        // Preview: the text of "Section 12" is scrolled to the asked height.
        const scroller = { scrollTop: 0 } as unknown as Element
        expect(showPlace(body, text, text.indexOf('Text of section 12.'), 0, scroller)).toBe(true)
        const shown = [...body.children].findIndex((child) => child.textContent === 'Text of section 12.')
        expect(scroller.scrollTop).toBe(shown * 100)
      })
    }
  }

  it('opens at the nearest drawn block, never at the end, when an offset is in something not drawn', () => {
    const text = '# One\n\n[r]: https://example.com\n\n# Two\n\n# Three\n'
    const body = lay(drawn(text))
    const scroller = { scrollTop: 0 } as unknown as Element
    expect(showPlace(body, text, text.indexOf('[r]') + 2, 0, scroller)).toBe(true)
    // The definition is drawn as nothing: the place is the start of the next block, "Two".
    expect(scroller.scrollTop).toBe(100)
  })
})

describe('the place field of a new page (UI-1-R-1)', () => {
  it('is not styled as a row of the Trash restore list', () => {
    const state = { place: { projectId: null, underParent: false }, chooses: true, chosen: { projectId: '', byHand: false }, projects: [], projectId: null, name: () => '', choose: () => {}, reset: () => {}, propose: () => {} }
    const { container } = render(<I18nProvider><DocPlaceField state={state} /></I18nProvider>)
    // .doc-place is a clickable flex row (knowledge.css): on the field it squeezed the select to a few characters.
    expect(container.querySelector('select')).not.toBeNull()
    expect(container.querySelector('.doc-place')).toBeNull()
  })
})
