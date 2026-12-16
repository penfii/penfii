import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { renderWithProviders } from '../../test/renderWithProviders'
import { MarkdownEditor } from './MarkdownEditor'
import type { MarkdownEditorProps } from './types'

const TABLE = '| Name | State |\n| --- | --- |\n| Una | Done |'
const ROW = '|  |  |'

/** A host whose text can also change from outside, the way a merge, a conflict or a restored draft does. */
function Host({ initial = TABLE, ...rest }: Partial<MarkdownEditorProps> & { initial?: string }) {
  const [value, setValue] = useState(initial)
  const [conflict, setConflict] = useState<MarkdownEditorProps['conflict']>(rest.conflict ?? null)
  const [invalidateOffers, setInvalidateOffers] = useState(false)
  return (
    <>
      <MarkdownEditor value={value} onChange={setValue} context="doc" submit="mod-enter" label="Text" toolbar="full" renderPreview={(text) => <div data-testid="rendered">{text}</div>} {...rest} conflict={conflict} invalidateOffers={invalidateOffers} />
      <button type="button" onClick={() => setValue(`${value}\n| theirs | row |`)}>outside change</button>
      <button type="button" onClick={() => setConflict({ onReapply: () => null, onDiscard: () => undefined })}>show conflict</button>
      <button type="button" onClick={() => setInvalidateOffers(true)}>show external conflict</button>
      <div data-testid="stored">{value}</div>
    </>
  )
}
const box = () => document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')!
const stored = () => screen.getByTestId('stored').textContent
function caretAtEnd() {
  const el = box()
  el.setSelectionRange(el.value.length, el.value.length)
}
const press = (init: KeyboardEventInit & { key: string }) => fireEvent.keyDown(box(), { cancelable: true, ...init })
const offer = () => screen.queryByRole('group', { name: 'The row you just added at the end of the table is empty.' })
/** Tab in the last cell: the add-row tool. */
function addRow() {
  const el = box()
  el.focus()
  el.setSelectionRange(el.value.length - 2, el.value.length - 2)
  press({ key: 'Tab' })
}

beforeEach(() => { localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US') })
afterEach(() => {
  localStorage.removeItem(LOCALE_STORAGE_KEY)
  cleanup()
})

describe('the empty last row offer (PFI-109)', () => {
  it('appears after the add-row tool, as a group with a live region around it, and the text is not changed by it', () => {
    renderWithProviders(<Host />)
    expect(offer()).toBeNull()
    addRow()
    expect(stored()).toBe(`${TABLE}\n${ROW}`)
    const group = offer()!
    expect(group).toBeTruthy()
    expect(within(group).getByText(/save it as it is/i)).toBeTruthy()
    expect(within(group).getByRole('button', { name: 'Keep' })).toBeTruthy()
    expect(within(group).getByRole('button', { name: 'Delete empty row' })).toBeTruthy()
    // What a screen reader hears: the group's name, and the polite live region that holds it (it exists before the offer does).
    expect(group.closest('[aria-live="polite"]')).toBeTruthy()
    expect(stored()).toBe(`${TABLE}\n${ROW}`)
  })

  it('Enter at the end of the last row adds a row and offers it the same way', () => {
    renderWithProviders(<Host />)
    const el = box()
    el.focus()
    caretAtEnd()
    press({ key: 'Enter' })
    expect(stored()).toBe(`${TABLE}\n${ROW}`)
    expect(offer()).toBeTruthy()
  })

  it('Keep takes the offer away and leaves the text as it is', () => {
    renderWithProviders(<Host />)
    addRow()
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }))
    expect(offer()).toBeNull()
    expect(stored()).toBe(`${TABLE}\n${ROW}`)
  })

  it('Delete takes out that row only, says so, and Undo puts the exact row back (and offers it again)', () => {
    renderWithProviders(<Host initial={`before\n\n${TABLE}\n\nafter  `} />)
    const el = box()
    el.focus()
    el.setSelectionRange(el.value.indexOf('Done') + 3, el.value.indexOf('Done') + 3)
    press({ key: 'Tab' })
    const withRow = `before\n\n${TABLE}\n${ROW}\n\nafter  `
    expect(stored()).toBe(withRow)
    fireEvent.click(screen.getByRole('button', { name: 'Delete empty row' }))
    expect(stored()).toBe(`before\n\n${TABLE}\n\nafter  `)
    expect(screen.getByRole('group', { name: 'Deleted 1 empty row.' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(stored()).toBe(withRow)
    expect(offer()).toBeTruthy()
  })

  it('goes away for good once anything is typed into the row, even if it is emptied again', () => {
    renderWithProviders(<Host />)
    addRow()
    const el = box()
    fireEvent.input(el, { target: { value: `${TABLE}\n| a |  |` } })
    expect(offer()).toBeNull()
    fireEvent.input(el, { target: { value: `${TABLE}\n${ROW}` } })
    expect(offer()).toBeNull()
  })

  it('is let go when the text changes from outside the box (a merge, a conflict, a restored draft)', () => {
    renderWithProviders(<Host />)
    addRow()
    expect(offer()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'outside change' }))
    expect(offer()).toBeNull()
    expect(stored()).toBe(`${TABLE}\n${ROW}\n| theirs | row |`)
  })

  it('withdraws the empty-row offer when an external save conflict arrives, while keeping the draft unchanged', () => {
    renderWithProviders(<Host />)
    addRow()
    expect(offer()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'show external conflict' }))
    expect(offer()).toBeNull()
    expect(stored()).toBe(`${TABLE}\n${ROW}`)
  })

  it('is let go when another row follows it', () => {
    renderWithProviders(<Host />)
    addRow()
    const el = box()
    fireEvent.input(el, { target: { value: `${TABLE}\n${ROW}\n| x | y |` } })
    expect(offer()).toBeNull()
  })

  it('stays while the person looks at Preview in the same edit, and Preview shows the row as written', () => {
    renderWithProviders(<Host />)
    addRow()
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByTestId('rendered').textContent).toBe(`${TABLE}\n${ROW}`)
    expect(offer()).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }))
    expect(offer()).toBeTruthy()
  })

  it('never offers a row that was not added by the tool: a saved empty row, a pasted one, a table insert', () => {
    renderWithProviders(<Host initial={`${TABLE}\n${ROW}`} />)
    expect(offer()).toBeNull()
    fireEvent.input(box(), { target: { value: `${TABLE}\n${ROW}\n${ROW}` } })
    expect(offer()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Table' }))
    expect(offer()).toBeNull()
  })

  it('exists only where the table tool does: a short box (a Ticket comment, a chat message) offers it once its formatting bar is open, never before', () => {
    renderWithProviders(<Host toolbar="compact" context="comment" />)
    addRow()
    expect(stored()).toBe(`${TABLE}\n${ROW}`)
    // the formatting bar is closed: the table tool is not there, so the offer is not either
    expect(offer()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Table' })).toBeNull()
    expect(screen.queryByRole('group', { name: /empty/i })).toBeNull()
  })

  it('a Ticket description box (full toolbar, the table tool in it) offers it', () => {
    renderWithProviders(<Host context="ticket-description" />)
    expect(screen.getAllByRole('button', { name: 'Table' }).length).toBeGreaterThan(0)
    addRow()
    expect(offer()).toBeTruthy()
  })
})
