import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CatalogPart, I18nProvider } from '../../i18n/I18nProvider'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { loadCatalogPart } from '../../i18n/catalog'
import { HistoryView, type HistorySide, type HistoryViewProps } from './HistoryView'
import { folded } from './DiffView'
import { compareTexts } from './diff/compare'
import { useHeld } from './useHeld'
import { useHistoryAddress } from './historyAddress'

await loadCatalogPart('en-US', 'pages')

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US'))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const side = (name: string, content: string, title = 'Procedure'): HistorySide => ({ name, content, title })

function view(over: Partial<HistoryViewProps> = {}) {
  const props: HistoryViewProps = {
    heading: 'Version history', subject: 'Procedure', onClose: vi.fn(),
    entries: [{ id: '2', label: 'Version 2', detail: 'A', current: true }, { id: '1', label: 'Version 1', detail: 'B', first: true }],
    selected: '2', onSelect: vi.fn(), bases: [{ id: '1', name: 'Version 1' }], base: '1', onBase: vi.fn(),
    before: side('Version 1', 'call within ten minutes\n\nold line'), after: side('Version 2', 'call within five minutes\n\nanother thing entirely'),
    render: (source) => <p>{source}</p>,
    ...over,
  }
  const all = <I18nProvider><CatalogPart name="pages"><HistoryView {...props} /></CatalogPart></I18nProvider>
  return { props, ...render(all) }
}

const button = (name: string) => screen.getByRole('button', { name, hidden: true })

describe('the history window', () => {
  it('counts the changes, and names each part by more than its colour', () => {
    const { container } = view()
    expect(screen.getByText('Changes: 3')).toBeTruthy()
    const parts = [...container.querySelectorAll('[data-change]')].map((part) => part.textContent)
    expect(parts[0]).toMatch(/^±Changed/)
    expect(parts[1]).toMatch(/^−Removed/)
    expect(parts[2]).toMatch(/^\+Added/)
  })

  it('says a changed reference as the page draws it, never as an address (PFI-348)', () => {
    // Stands for the page's drawing: the name in place of the address.
    const names: Record<string, string> = { 'penfii:ticket/aaa': 'OPS-1', 'penfii:ticket/bbb': 'OPS-2' }
    const { container } = view({
      before: side('Version 1', 'see [#](penfii:ticket/aaa) and [#](penfii:ticket/bbb)'),
      after: side('Version 2', 'see [#](penfii:ticket/bbb) and [restricted](penfii:restricted/abcdefgh12345678)'),
      render: (source) => <p>{source.replace(/\[[^\]]*\]\((penfii:[^)]+)\)/g, (all, url: string) => names[url] ?? all)}</p>,
    })
    const notes = container.querySelector('ul.hview-notes')!.textContent
    expect(notes).toBe('Reference: OPS-1 → (a reference you cannot see)')
  })

  it('goes from change to change with buttons, keeps the focus on the button and marks the change', () => {
    const { container } = view()
    const stops = container.querySelectorAll('[data-change]')
    const next = button('Next change')
    const marked = () => [...stops].map((stop) => stop.hasAttribute('data-current'))
    next.focus()
    fireEvent.click(next)
    expect(marked()).toEqual([true, false, false])
    fireEvent.click(next)
    expect(marked()).toEqual([false, true, false])
    fireEvent.click(next)
    fireEvent.click(next)
    expect(marked()).toEqual([false, false, true])
    expect(document.activeElement).toBe(next)
    expect(screen.getAllByRole('status').some((status) => status.textContent?.endsWith('change 3 of 3'))).toBe(true)
    fireEvent.click(button('Previous change'))
    expect(marked()).toEqual([false, true, false])
  })

  it('scrolls to a change only when asked, and starts at none for another base or the choice of a restore', () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = scrolled
    const { props, rerender } = view({ bases: [{ id: '1', name: 'Version 1' }, { id: '0', name: 'Version 0' }] })
    const draw = (over: Partial<HistoryViewProps>) => rerender(<I18nProvider><CatalogPart name="pages"><HistoryView {...props} {...over} /></CatalogPart></I18nProvider>)
    const place = () => screen.queryAllByRole('status', { hidden: true }).some((status) => status.textContent?.includes('change 1 of'))
    fireEvent.click(button('Next change'))
    expect(scrolled).toHaveBeenCalledTimes(1)
    // The text drawn again keeps the mark and leaves the scroll alone.
    draw({ after: side('Version 2', 'call within two minutes\n\nanother thing entirely') })
    expect(document.querySelectorAll('[data-current]')).toHaveLength(1)
    expect(scrolled).toHaveBeenCalledTimes(1)
    draw({ preview: { heading: 'Restore', note: () => '', onBack: vi.fn(), footer: null } })
    expect(document.querySelector('[data-current]')).toBeNull()
    expect(scrolled).toHaveBeenCalledTimes(1)
    draw({})
    fireEvent.click(button('Next change'))
    expect(place()).toBe(true)
    draw({ base: '0' })
    expect(place()).toBe(false)
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('brings the chosen line of a long list into view, again while lines still come, and then leaves the list alone', () => {
    // The list shows 100 pixels; the chosen line is 500 further down.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: Element) {
      const top = this.matches('.hview-entry[aria-current="true"]') ? 500 - document.querySelector('.hview-list')!.scrollTop : 0
      return { top, bottom: top + (this.matches('.hview-entry') ? 40 : 100), height: this.matches('.hview-entry') ? 40 : 100, width: 1000, left: 0, right: 1000, x: 0, y: top, toJSON: () => null }
    })
    const { props, rerender } = view({ filling: true })
    const draw = (over: Partial<HistoryViewProps>) => rerender(<I18nProvider><CatalogPart name="pages"><HistoryView {...props} {...over} /></CatalogPart></I18nProvider>)
    const list = document.querySelector('.hview-list')!
    expect(list.scrollTop).toBe(470)
    list.scrollTop = 0
    draw({ filling: false })
    expect(list.scrollTop).toBe(470)
    list.scrollTop = 0
    draw({ filling: false, entries: [...props.entries!, { id: '0', label: 'Version 0', detail: 'C' }] })
    expect(list.scrollTop).toBe(0)
  })

  it('opens the first version as its full text', () => {
    view({ before: null, after: side('Version 1', 'the whole first text'), selected: '1' })
    expect(screen.getByText('This is the first version. There is nothing earlier to compare with, so all of it is shown.')).toBeTruthy()
    expect(screen.getByText('the whole first text')).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'View', hidden: true })).toBeNull()
  })

  it('says that what is shown is the same, and spacing only when only spacing differs', () => {
    view({ before: side('Version 1', 'one\n\n\ntwo'), after: side('Version 2', 'one\n\ntwo') })
    expect(screen.getByText(/What is shown is the same\. Spaces or line breaks differ in the source\./)).toBeTruthy()
    cleanup()
    view({ before: side('Version 1', 'ask [restricted](penfii:restricted/AAAAAAAAAAAA)'), after: side('Version 2', 'ask [restricted](penfii:restricted/BBBBBBBBBBBB)') })
    expect(screen.getByText(/What is shown is the same\./).textContent).not.toMatch(/Spaces/)
  })

  it('tells a change of the title alone', () => {
    view({ before: side('Version 1', 'same', 'Outage plan'), after: side('Version 2', 'same', 'Outage procedure') })
    expect(screen.getByText('Changes: 1')).toBeTruthy()
    expect(screen.queryByText(/What is shown is the same/)).toBeNull()
  })

  it('compares a text over 200KB as source until asked to draw it', () => {
    const long = `${'word '.repeat(45_000)}\n\nend`
    const drawn = vi.fn((source: string) => <p>{source.slice(0, 10)}</p>)
    view({ before: side('Version 1', long), after: side('Version 2', `${long} changed`), render: drawn })
    expect(screen.getByText('The text is large, so its source is compared.')).toBeTruthy()
    expect(drawn).not.toHaveBeenCalled()
    fireEvent.click(button('Show formatted (may be slow)'))
    expect(drawn).toHaveBeenCalled()
  })

  it('copies a removed part with plain words for a hidden reference', async () => {
    const writeText = vi.fn(async (_text: string) => undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    view({ before: side('Version 1', 'keep\n\nask [restricted](penfii:restricted/AAAAAAAAAAAA) first'), after: side('Version 2', 'keep') })
    fireEvent.click(button('Copy the removed part'))
    expect(writeText).toHaveBeenCalledWith('ask (a reference you cannot see) first')
    vi.unstubAllGlobals()
  })

  it('offers side by side only where the text has the room', () => {
    view()
    // Nothing is measured here: the text has no room of its own.
    expect(within(screen.getByRole('group', { name: 'Columns', hidden: true })).getByRole('button', { name: 'Side by side', hidden: true })).toHaveProperty('disabled', true)
  })
})

describe('folding', () => {
  it('folds three or more unchanged parts and keeps the heading above the next change', () => {
    const text = (last: string) => `## One\n\na\n\nb\n\nc\n\n## Two\n\nd\n\ne\n\nf\n\n${last}`
    const items = folded(compareTexts(text('old words here'), text('new words here')).rows)
    expect(items.map((item) => ('fold' in item ? `fold ${item.fold.length}` : item.row.type))).toEqual(['fold 4', 'same', 'fold 3', 'changed'])
  })
})

describe('the text being read', () => {
  it('stays while another save arrives, moves when asked, and goes with the access', () => {
    function Probe({ value, lost }: { value: string | undefined; lost: boolean }) {
      const held = useHeld('doc', value, lost, (a, b) => a === b)
      return <><p>{held.held ?? 'nothing'}</p>{held.newer ? <button onClick={held.refresh}>again</button> : null}</>
    }
    const { rerender } = render(<Probe value="first" lost={false} />)
    rerender(<Probe value="second" lost={false} />)
    expect(screen.getByText('first')).toBeTruthy()
    fireEvent.click(button('again'))
    expect(screen.getByText('second')).toBeTruthy()
    rerender(<Probe value={undefined} lost />)
    expect(screen.getByText('nothing')).toBeTruthy()
  })
})

describe('the address', () => {
  function Probe() {
    const history = useHistoryAddress()
    const location = useLocation()
    const navigate = useNavigate()
    const [seen, setSeen] = useState('')
    return (
      <>
        <p data-testid="at">{location.search}</p>
        <p>{seen}</p>
        <button onClick={() => history.open()}>open</button>
        <button onClick={() => history.select('3', '2')}>choose</button>
        <button onClick={() => { void navigate(-1); setSeen('back') }}>back</button>
        <button onClick={history.close}>close</button>
      </>
    )
  }
  const at = () => screen.getByTestId('at').textContent

  it('adds one step to open, replaces it to choose, and one Back closes', () => {
    render(<MemoryRouter initialEntries={['/before', '/docs?doc=d1']} initialIndex={1}><Probe /></MemoryRouter>)
    fireEvent.click(button('open'))
    expect(at()).toBe('?doc=d1&history=current')
    fireEvent.click(button('choose'))
    expect(at()).toBe('?doc=d1&history=3&compare=2')
    fireEvent.click(button('back'))
    expect(at()).toBe('?doc=d1')
  })

  it('closes a window opened by a link without leaving the page', () => {
    render(<MemoryRouter initialEntries={['/docs?doc=d1&history=3&compare=2']}><Probe /></MemoryRouter>)
    fireEvent.click(button('close'))
    expect(at()).toBe('?doc=d1')
  })
})
