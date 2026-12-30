import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DISPLAY_DEFAULT, saveDisplay } from '../../design/display'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { renderWithProviders } from '../../test/renderWithProviders'
import { ShortcutHelpProvider } from '../help/ShortcutHelp'
import { MarkdownEditor } from './MarkdownEditor'
import { RichTextEnvContext, type RichTextEnv } from '../../markdown/env'
import type { Candidate, FileProvider, UploadResult, MarkdownEditorProps, MentionProvider, TemplateProvider } from './types'

type Overrides = Partial<MarkdownEditorProps> & { initial?: string }

function Host({ initial = '', ...rest }: Overrides) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <MarkdownEditor value={value} onChange={setValue} context="chat" submit="enter" label="Message" toolbar="full" renderPreview={(text) => <div data-testid="rendered">{text.toUpperCase()}</div>} {...rest} />
      {/* What the Editor hands out: the stored form. */}
      <div data-testid="stored" hidden>{value}</div>
    </>
  )
}
const box = () => document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')!
function type(text: string) {
  const el = box()
  fireEvent.input(el, { target: { value: el.value + text } })
  el.setSelectionRange(el.value.length, el.value.length)
}
function setText(text: string, caret = text.length) {
  const el = box()
  fireEvent.input(el, { target: { value: text } })
  el.setSelectionRange(caret, caret)
}
/** A key press the way a browser reports one: true when nothing called preventDefault on it. */
function press(init: KeyboardEventInit & { key: string }): boolean {
  return fireEvent.keyDown(box(), { cancelable: true, ...init })
}

const ALICE = '0a1b2c3d-0000-4000-8000-00000000a11c'
const TICKET = '0a1b2c3d-0000-4000-8000-0000000071c7'
const TOKEN_LINK = '[restricted](penfii:restricted/AbC123_-xyz)'

beforeEach(() => {
  vi.useRealTimers()
  localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US')
})
afterEach(() => {
  localStorage.removeItem(LOCALE_STORAGE_KEY)
  cleanup()
  vi.restoreAllMocks()
  delete (document as { execCommand?: unknown }).execCommand
})

describe('the emoji button is the same in every place', () => {
  it.each(['doc', 'ticket-description', 'comment', 'message-edit'] as const)('opens the picker in a %s, and never just types a colon', async (context) => {
    renderWithProviders(<Host context={context} submit="mod-enter" toolbar="full" />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Emoji' })[0]!)
    expect(await screen.findByRole('dialog', { name: /emoji/i })).toBeTruthy()
    expect(box().value).toBe('')
  })
})

describe('submit modes', () => {
  it('enter: Enter submits, Shift+Enter is a new line, Ctrl/Cmd+Enter submits too', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host onSubmit={onSubmit} />)
    type('hello')
    expect(press({ key: 'Enter', shiftKey: true })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(press({ key: 'Enter' })).toBe(false)
    expect(onSubmit).toHaveBeenCalledTimes(1)
    press({ key: 'Enter', ctrlKey: true })
    press({ key: 'Enter', metaKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(3)
  })

  it('mod-enter: plain Enter is a new line; only Ctrl/Cmd+Enter submits', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host submit="mod-enter" context="comment" onSubmit={onSubmit} />)
    type('text')
    expect(press({ key: 'Enter' })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
    press({ key: 'Enter', ctrlKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('none: Enter is a new line and Ctrl+Enter still calls onSubmit only when the host gave one', () => {
    renderWithProviders(<Host submit="none" context="doc" />)
    type('x')
    expect(() => press({ key: 'Enter', ctrlKey: true })).not.toThrow()
    expect(press({ key: 'Enter' })).toBe(true)
  })

  it('never submits, picks or cancels while an input method is composing (isComposing, or the late keyCode 229)', () => {
    const onSubmit = vi.fn()
    const onCancel = vi.fn()
    renderWithProviders(<Host onSubmit={onSubmit} onCancel={onCancel} />)
    type('한')
    expect(press({ key: 'Enter', isComposing: true })).toBe(true)
    expect(press({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(press({ key: 'Escape', isComposing: true })).toBe(true)
    expect(press({ key: 'Enter', ctrlKey: true, isComposing: true })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('enter: Enter inside an open fenced code block is a new line', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host onSubmit={onSubmit} />)
    setText('```js\nconst a = 1')
    expect(press({ key: 'Enter' })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
    setText('```js\ncode\n```\nafter')
    expect(press({ key: 'Enter' })).toBe(false)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('enter: a code block made from the toolbar starts a multi-line edit that says so and can go back', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host onSubmit={onSubmit} />)
    type('note')
    fireEvent.click(screen.getByRole('button', { name: 'Code block' }))
    const badge = screen.getByRole('status')
    expect(badge.textContent).toMatch(/Multi-line/)
    expect(press({ key: 'Enter' })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
    press({ key: 'Enter', ctrlKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    fireEvent.click(within(badge).getByRole('button', { name: 'Send with Enter' }))
    expect(screen.queryByText(/Multi-line/)).toBeNull()
    setText('after the block')
    expect(press({ key: 'Enter' })).toBe(false)
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it('the multi-line state ends when the text is emptied (a sent message)', () => {
    renderWithProviders(<Host />)
    fireEvent.click(screen.getByRole('button', { name: 'Table' }))
    expect(screen.getByText(/Multi-line/)).toBeTruthy()
    setText('')
    expect(screen.queryByText(/Multi-line/)).toBeNull()
  })

  it('Escape without a menu calls onCancel; the page does not see it', () => {
    const onCancel = vi.fn()
    const outer = vi.fn()
    renderWithProviders(<div onKeyDown={outer}><Host submit="mod-enter" onCancel={onCancel} /></div>)
    expect(press({ key: 'Escape' })).toBe(false)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(outer).not.toHaveBeenCalled()
  })
})

describe('format and undo', () => {
  it('a toolbar format is one insertText of the smallest changed range (one undo step)', () => {
    const calls: Array<{ command: string; text?: string; from: number; to: number }> = []
    ;(document as unknown as { execCommand: unknown }).execCommand = (command: string, _ui: boolean, text?: string) => {
      const el = document.activeElement as HTMLTextAreaElement
      calls.push({ command, text, from: el.selectionStart, to: el.selectionEnd })
      el.setRangeText(text ?? '', el.selectionStart, el.selectionEnd, 'end')
      fireEvent.input(el)
      return true
    }
    renderWithProviders(<Host initial="hello world" />)
    box().focus()
    box().setSelectionRange(6, 11)
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    expect(box().value).toBe('hello **world**')
    expect(calls).toEqual([{ command: 'insertText', text: '**world**', from: 6, to: 11 }])
    expect([box().selectionStart, box().selectionEnd]).toEqual([8, 13])
    fireEvent.click(screen.getByRole('button', { name: 'Bold' }))
    expect(box().value).toBe('hello world')
  })

  it('works without execCommand (a plain DOM) and still tells the host', () => {
    renderWithProviders(<Host initial="abc" />)
    box().setSelectionRange(0, 3)
    fireEvent.click(screen.getByRole('button', { name: 'Italic' }))
    expect(box().value).toBe('*abc*')
  })

  it('shortcuts and toolbar share one path; the toolbar shows the pressed state and the chord', () => {
    renderWithProviders(<Host initial="x" />)
    box().setSelectionRange(0, 1)
    expect(press({ key: 'b', ctrlKey: true })).toBe(false)
    expect(box().value).toBe('**x**')
    box().setSelectionRange(2, 3)
    fireEvent.select(box())
    expect(screen.getByRole('button', { name: 'Bold' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: 'Bold' }).getAttribute('title')).toMatch(/Ctrl\+B|Cmd\+B/)
    press({ key: 'k', ctrlKey: true })
    expect(box().value).toContain('](https://)')
  })

  it('Ctrl+K with nothing selected, the words, then Tab: the address is selected to be typed (CC-07)', () => {
    renderWithProviders(<Host initial="" />)
    press({ key: 'k', ctrlKey: true })
    const el = box()
    fireEvent.input(el, { target: { value: el.value.slice(0, el.selectionStart) + '회의록' + el.value.slice(el.selectionEnd) } })
    el.setSelectionRange(4, 4)
    expect(el.value).toBe('[회의록](https://)')
    expect(press({ key: 'Tab' })).toBe(false)
    expect(el.value.slice(el.selectionStart, el.selectionEnd)).toBe('https://')
    // With the address written, Tab is the browser's again.
    setText('[회의록](https://a.b)', 3)
    expect(press({ key: 'Tab' })).toBe(true)
  })

  it('a link pasted over a selection makes the selection its words', () => {
    renderWithProviders(<Host initial="see docs" />)
    box().setSelectionRange(4, 8)
    fireEvent.paste(box(), { clipboardData: { files: [], getData: () => 'https://a.b/c' } })
    expect(box().value).toBe('see [docs](https://a.b/c)')
  })

  it('a pasted address cannot close the link early or add a reference of its own', () => {
    renderWithProviders(<Host initial="see docs" />)
    box().setSelectionRange(4, 8)
    fireEvent.paste(box(), { clipboardData: { files: [], getData: () => `https://a.b/x)[@](penfii:user/${ALICE})` } })
    expect(box().value).toBe(`see [docs](https://a.b/x%29[@]%28penfii:user/${ALICE}%29)`)
    expect(box().value).not.toContain('](penfii:')
    cleanup()
    renderWithProviders(<Host initial={'a]b\\c'} />)
    box().setSelectionRange(0, 5)
    fireEvent.paste(box(), { clipboardData: { files: [], getData: () => 'https://a.b/<x>' } })
    expect(box().value).toBe('[a\\]b\\\\c](https://a.b/%3Cx%3E)')
  })
  const clip = (data: Record<string, string>) => ({ clipboardData: { files: [], getData: (type: string) => data[type] ?? '' } })

  it('cells pasted from a spreadsheet become a table on lines of their own, in one undo step (CC-18)', () => {
    renderWithProviders(<Host initial="상태: 끝" />)
    box().setSelectionRange(4, 4)
    const allowed = fireEvent.paste(box(), clip({ 'text/plain': '이름\t상태\n유나\t완료', 'text/html': '' }))
    expect(allowed).toBe(false)
    expect(box().value).toBe('상태: \n\n| 이름 | 상태 |\n| --- | --- |\n| 유나 | 완료 |\n\n끝')
  })

  it('a copied link keeps its address (CC-19a); Ctrl+Shift+V and a code block keep the plain text', () => {
    renderWithProviders(<Host initial="" />)
    expect(fireEvent.paste(box(), clip({ 'text/plain': '담당 위키', 'text/html': '<a href="https://wiki.example.com/x">담당 위키</a>' }))).toBe(false)
    expect(box().value).toBe('[담당 위키](https://wiki.example.com/x)')
    cleanup()
    renderWithProviders(<Host initial="" />)
    press({ key: 'V', ctrlKey: true, shiftKey: true })
    expect(fireEvent.paste(box(), clip({ 'text/plain': 'a\tb\nc\td', 'text/html': '<a href="https://e.com">x</a>' }))).toBe(true)
    cleanup()
    renderWithProviders(<Host initial={'```\n\n```'} />)
    box().setSelectionRange(4, 4)
    expect(fireEvent.paste(box(), clip({ 'text/plain': 'a\tb\nc\td', 'text/html': '' }))).toBe(true)
  })
})

describe('slash menu', () => {
  const noteMenu = () => screen.queryByRole('listbox')
  it('opens at a line start, filters by Korean and English, and replaces only the command token', () => {
    renderWithProviders(<Host initial="" />)
    setText('first line\n/')
    expect(noteMenu()).not.toBeNull()
    setText('first line\n/표')
    const options = screen.getAllByRole('option')
    expect(options[0]!.textContent).toMatch(/Table/)
    expect(press({ key: 'Enter' })).toBe(false)
    expect(box().value.startsWith('first line\n\n| Column 1 | Column 2 | Column 3 |')).toBe(true)
    expect(box().value).not.toContain('/표')
    expect(noteMenu()).toBeNull()
  })

  it('shows each entry\'s Markdown and chord beside its name, but keeps them out of the name (PFI-125)', () => {
    renderWithProviders(<Host initial="" />)
    setText('/')
    const option = (name: string) => screen.getAllByRole('option').find((row) => row.querySelector('.md-option-name')?.textContent === name)!
    const bold = option('Bold')
    expect(bold.querySelector('code')?.textContent).toBe('**text**')
    expect(bold.querySelector('kbd')?.textContent).toMatch(/^(Ctrl|Cmd)\+B$/)
    expect(screen.getByRole('option', { name: 'Bold' })).toBe(bold)
    expect(document.getElementById(bold.getAttribute('aria-describedby')!)?.textContent).toContain('**text**')
    expect(option('Checklist').querySelector('code')?.textContent).toBe('- [ ]')
    expect(option('Checklist').querySelector('kbd')).toBeNull()
    expect(option('Heading 1').querySelector('kbd')).toBeNull()
  })

  it('/table 4x2 and /code ts and /mermaid use their argument', () => {
    renderWithProviders(<Host submit="mod-enter" />)
    setText('/table 4x2')
    press({ key: 'Enter' })
    expect(box().value.split('\n').filter((line) => line.startsWith('|'))).toHaveLength(5)
    setText('/code ts')
    press({ key: 'Tab' })
    expect(box().value).toBe('```ts\n\n```\n')
    setText('/mermaid seq')
    press({ key: 'Enter' })
    expect(box().value).toContain('sequenceDiagram')
  })

  it('does not open inside a URL, a path, an address or code', () => {
    renderWithProviders(<Host />)
    for (const text of ['https://a.b/c', 'a/b', '```\n/ta', '`x /ta']) {
      setText(text)
      expect(noteMenu()).toBeNull()
    }
  })

  it('arrows move, Enter and Tab pick, Escape closes the menu and keeps the slash as typed — and not the parent', () => {
    const onCancel = vi.fn()
    renderWithProviders(<Host onCancel={onCancel} />)
    setText('/')
    press({ key: 'ArrowDown' })
    expect(screen.getAllByRole('option')[1]!.getAttribute('aria-selected')).toBe('true')
    expect(box().getAttribute('aria-activedescendant')).toBe(screen.getAllByRole('option')[1]!.id)
    press({ key: 'ArrowUp' })
    press({ key: 'ArrowUp' })
    expect(screen.getAllByRole('option').at(-1)!.getAttribute('aria-selected')).toBe('true')
    expect(press({ key: 'Escape' })).toBe(false)
    expect(noteMenu()).toBeNull()
    expect(box().value).toBe('/')
    expect(onCancel).not.toHaveBeenCalled()
    press({ key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('tells a screen reader politely how many rows the menu has; the chosen row is its active descendant (CC-20)', () => {
    renderWithProviders(<Host />)
    const live = () => document.querySelector('.md-editor [aria-live="polite"]')!.textContent
    expect(live()).toBe('')
    setText('/')
    expect(live()).toBe(`Results: ${String(screen.getAllByRole('option').length)}`)
    setText('/zzzz')
    expect(live()).toBe('Results: 0')
    press({ key: 'Escape' })
    expect(live()).toBe('')
  })

  it('with a menu open Enter does not send, even when nothing matches; while composing it does not pick', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host onSubmit={onSubmit} />)
    setText('/zzzz')
    expect(screen.getByText(/No matching command/)).toBeTruthy()
    expect(press({ key: 'Enter' })).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    setText('/표')
    expect(press({ key: 'Enter', isComposing: true })).toBe(true)
    expect(press({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(box().value).toBe('/표')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('shows entries only for the providers it has', () => {
    renderWithProviders(<Host />)
    setText('/')
    expect(screen.queryByRole('option', { name: /Attach a file/ })).toBeNull()
    expect(screen.queryByRole('option', { name: /Template/ })).toBeNull()
    cleanup()
    const templates: TemplateProvider = { list: async () => [], load: async () => '' }
    const files: FileProvider = { canAttach: true, upload: async () => ({ id: ALICE, name: 'x', kind: 'file' as const }) }
    renderWithProviders(<Host templates={templates} files={files} />)
    setText('/')
    expect(screen.getByRole('option', { name: /Attach a file/ })).toBeTruthy()
    expect(screen.getByRole('option', { name: /Template/ })).toBeTruthy()
  })

  it('draws attach as the line icon of the composer, not as an emoji, in the short row and in the toolbar', () => {
    const files: FileProvider = { canAttach: true, upload: async () => ({ id: ALICE, name: 'x', kind: 'file' as const }) }
    for (const toolbar of ['compact', 'full'] as const) {
      renderWithProviders(<Host toolbar={toolbar} files={files} />)
      const attach = screen.getByRole('button', { name: /Attach/ })
      expect(attach.querySelector('svg')).toBeTruthy()
      expect(attach.textContent).toBe('')
      cleanup()
    }
  })

  it('offers Attach a file in a short box whose host owns the attach, and presses the host\'s own button (C-2)', () => {
    const hostAttach = vi.fn()
    renderWithProviders(<Host toolbar="compact" attach={<button type="button" aria-label="Host attach" onClick={hostAttach} />} />)
    setText('/file')
    expect(screen.getByRole('option', { name: /Attach a file/ })).toBeTruthy()
    press({ key: 'Enter' })
    expect(hostAttach).toHaveBeenCalledTimes(1)
    expect(box().value).toBe('')
  })
})

describe('the space after a chosen mention (PFI-127)', () => {
  const sora: Candidate[] = [{ id: ALICE, kind: 'USER', label: '한소라' }]
  const mention = `[@한소라](penfii:user/${ALICE})`
  async function picked() {
    vi.useFakeTimers()
    renderWithProviders(<Host mentions={{ search: async () => sora }} />)
    setText('@한소')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    press({ key: 'Enter' })
    expect(box().value).toBe(`${mention} `)
  }
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(5) })

  it.each(['님', '께'])('takes the space away when the next typed text starts with %s, in the text that is stored', async (honorific) => {
    await picked()
    type(honorific)
    await settle()
    expect(box().value).toBe(`${mention}${honorific}`)
    expect(screen.getByTestId('stored').textContent).toBe(`[@](penfii:user/${ALICE})${honorific}`)
    expect(box().selectionStart).toBe(`${mention}${honorific}`.length)
  })

  it('waits for the input method to commit before it looks (a composing ㄴ or 니 is not 님)', async () => {
    await picked()
    fireEvent.compositionStart(box())
    type('ㄴ')
    await settle()
    expect(box().value).toBe(`${mention} ㄴ`)
    setText(`${mention} 님`)
    await settle()
    expect(box().value).toBe(`${mention} 님`)
    fireEvent.compositionEnd(box(), { data: '님' })
    await settle()
    expect(box().value).toBe(`${mention}님`)
  })

  it('keeps the space for an ordinary word, English and punctuation, and for a commit that is not an honorific', async () => {
    for (const next of ['확인 부탁드려요', 'ok', ',', '니']) {
      await picked()
      fireEvent.compositionStart(box())
      type(next)
      fireEvent.compositionEnd(box(), { data: next })
      await settle()
      expect(box().value).toBe(`${mention} ${next}`)
      type('님')
      await settle()
      expect(box().value).toBe(`${mention} ${next}님`)
      cleanup()
    }
  })

  it('Backspace is left to remove just the space, then ordinary typing follows (에게)', async () => {
    await picked()
    expect(press({ key: 'Backspace' })).toBe(true)
    setText(mention)
    type('에게')
    await settle()
    expect(box().value).toBe(`${mention}에게`)
    // The next Backspace is the usual one.
    expect(press({ key: 'Backspace' })).toBe(true)
  })

  it('ends when the caret moves, a key is pressed or the text is clicked, and then 님 keeps its space', async () => {
    for (const end of [() => { press({ key: 'ArrowLeft' }); box().setSelectionRange(mention.length + 1, mention.length + 1) }, () => fireEvent.click(box()), () => { fireEvent.blur(box()); box().focus() }]) {
      await picked()
      end()
      type('님')
      await settle()
      expect(box().value).toBe(`${mention} 님`)
      cleanup()
    }
  })

  it('does not take the space for pasted text or when text before it was edited', async () => {
    await picked()
    fireEvent.paste(box(), { clipboardData: { getData: () => '님', files: [], types: ['text/plain'] } })
    type('님')
    await settle()
    expect(box().value.endsWith(' 님')).toBe(true)
    cleanup()
    await picked()
    box().setSelectionRange(0, 0)
    fireEvent.input(box(), { target: { value: `x${mention} ` } })
    box().setSelectionRange(1, 1)
    await settle()
    type('님')
    await settle()
    expect(box().value).toBe(`x${mention} 님`)
  })
})

describe('@ and : menus', () => {
  const people: Candidate[] = [{ id: ALICE, kind: 'USER', label: 'Alice', sublabel: 'Team' }, { id: TICKET.toUpperCase(), kind: 'TICKET', label: 'PFI-1 Fix' }]
  const provider = (search: MentionProvider['search']): MentionProvider => ({ search })

  it('searches after a short delay, inserts the neutral-label link, and never saves or notifies by itself', async () => {
    vi.useFakeTimers()
    const search = vi.fn(async (_q: string, _s: AbortSignal) => people)
    const onSubmit = vi.fn()
    renderWithProviders(<Host mentions={provider(search)} onSubmit={onSubmit} />)
    setText('hi @al')
    expect(search).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(search).toHaveBeenCalledWith('al', expect.any(AbortSignal))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['AliceTeam', 'PFI-1 Fix'])
    press({ key: 'Enter' })
    // The stored form of CONTRACT.md 2.2: neutral label, lower-case id; the name is only shown in the box (M38).
    expect(box().value).toBe(`hi [@Alice](penfii:user/${ALICE}) `)
    expect(screen.getByTestId('stored').textContent).toBe(`hi [@](penfii:user/${ALICE}) `)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('Enter while the list for what was just typed is loading waits for it: never the previous name (area 3, all engines)', async () => {
    vi.useFakeTimers()
    const chloe = '33333333-3333-4333-8333-333333333333'
    const sora: Candidate[] = [{ id: ALICE, kind: 'USER', label: '한소라' }]
    const found: Candidate[] = [{ id: chloe, kind: 'USER', label: 'Chloé' }]
    renderWithProviders(<Host mentions={provider(async (query) => (query.startsWith('chl') ? found : sora))} />)
    setText('참석: @한소')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    press({ key: 'Enter' })
    expect(box().value).toBe(`참석: [@한소라](penfii:user/${ALICE}) `)
    // Typed on at once: the rows on screen still answer "@한소" when Enter comes.
    setText(`${box().value}, @chl`)
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['한소라'])
    press({ key: 'Enter' })
    expect(box().value).toBe(`참석: [@한소라](penfii:user/${ALICE}) , @chl`)
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(box().value).toBe(`참석: [@한소라](penfii:user/${ALICE}) , [@Chloé](penfii:user/${chloe}) `)
  })

  it('a space keeps the @ list open while a row on screen still holds what was typed (area 3 item 4)', async () => {
    vi.useFakeTimers()
    const DOC = '44444444-4444-4444-8444-444444444444'
    const notes: Candidate[] = [{ id: DOC, kind: 'DOC', label: '[CC] 웹 리뉴얼 주간 회의', sublabel: 'Global Website' }]
    const search = vi.fn(async (_q: string, _s: AbortSignal) => notes)
    renderWithProviders(<Host mentions={provider(search)} />)
    setText('회의록: @웹')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    setText('회의록: @웹 ')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['[CC] 웹 리뉴얼 주간 회의Global Website'])
    setText('회의록: @웹 리뉴얼')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(search).toHaveBeenLastCalledWith('웹 리뉴얼', expect.any(AbortSignal))
    press({ key: 'Enter' })
    expect(box().value).toBe(`회의록: [\\[CC\\] 웹 리뉴얼 주간 회의](penfii:doc/${DOC}) `)
  })

  it('"@한소라 확인" closes at the space, and Enter in chat then sends at once', async () => {
    vi.useFakeTimers()
    const onSubmit = vi.fn()
    const search = vi.fn(async () => [{ id: ALICE, kind: 'USER' as const, label: '한소라' }])
    renderWithProviders(<Host mentions={provider(search)} onSubmit={onSubmit} />)
    setText('@한소라')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    setText('@한소라 ')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    setText('@한소라 확인')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    // No search is waited for: the key sends in the same event.
    press({ key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenCalledTimes(1)
  })

  it('Enter while loading does nothing more when the answer is empty: the typed text stays and nothing is sent', async () => {
    vi.useFakeTimers()
    const onSubmit = vi.fn()
    renderWithProviders(<Host mentions={provider(async () => [])} onSubmit={onSubmit} />)
    setText('@nobody')
    press({ key: 'Enter' })
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(box().value).toBe('@nobody')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('a picked name with a backtick, after an unpaired backtick, still leaves the Editor neutral (review R1)', async () => {
    vi.useFakeTimers()
    const odd: Candidate[] = [{ id: ALICE, kind: 'USER', label: '김`철수', name: '김`철수' }]
    renderWithProviders(<Host mentions={provider(async () => odd)} />)
    setText('@김')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    press({ key: 'Enter' })
    expect(box().value).toBe(`[@김'철수](penfii:user/${ALICE}) `)
    // A backtick written before it would open a code span that a backtick in the name could close.
    setText(`\` ${box().value}x`)
    expect(screen.getByTestId('stored').textContent).toBe(`\` [@](penfii:user/${ALICE}) x`)
  })

  it('a ticket pick is [#](penfii:ticket/…) with the id in lower case', async () => {
    vi.useFakeTimers()
    renderWithProviders(<Host mentions={provider(async () => people)} />)
    setText('@p')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    press({ key: 'ArrowDown' })
    press({ key: 'Enter' })
    expect(box().value).toBe(`[#](penfii:ticket/${TICKET}) `)
  })

  it('drops an answer to an older question', async () => {
    vi.useFakeTimers()
    const answers: Array<(value: Candidate[]) => void> = []
    const search = vi.fn((_query: string) => new Promise<Candidate[]>((resolve) => { answers.push(resolve) }))
    renderWithProviders(<Host mentions={provider(search)} />)
    setText('@a')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    setText('@al')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(search).toHaveBeenCalledTimes(2)
    await act(async () => { answers[1]!([{ id: ALICE, kind: 'USER', label: 'Newer' }]); answers[0]!([{ id: TICKET, kind: 'USER', label: 'Older' }]) })
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Newer'])
  })

  it('says it is searching, says nothing was found, and offers a retry after a failure', async () => {
    vi.useFakeTimers()
    const search = vi.fn<MentionProvider['search']>().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce([])
    renderWithProviders(<Host mentions={provider(search)} />)
    setText('@q')
    expect(screen.getByText('Searching…')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(screen.getByRole('alert').textContent).toMatch(/Could not load/)
    expect(press({ key: 'Enter' })).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(screen.getByText('Nothing found.')).toBeTruthy()
  })

  it('does not open @ in an address and leaves a literal @ when Escape is pressed', async () => {
    vi.useFakeTimers()
    const search = vi.fn(async (_q: string, _s: AbortSignal) => people)
    renderWithProviders(<Host mentions={provider(search)} />)
    setText('mail a@b')
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    expect(search).not.toHaveBeenCalled()
    setText('hi @al')
    press({ key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(box().value).toBe('hi @al')
  })

  it('after Escape the menu stays closed while that trigger is typed on, and opens for a new one at the same place', async () => {
    vi.useFakeTimers()
    const search = vi.fn(async (_q: string, _s: AbortSignal) => people)
    renderWithProviders(<Host mentions={provider(search)} submit="mod-enter" />)
    // The E2E case (channel-ticket-ux): a slash command is Escaped, then the text is replaced by an @ at the same offset.
    setText('x\n/ref')
    expect(screen.getByRole('listbox')).toBeTruthy()
    press({ key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    setText('x\n/refe')
    expect(screen.queryByRole('listbox')).toBeNull()
    setText('x\n/re')
    expect(screen.queryByRole('listbox')).toBeNull()
    setText('x\n@al')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(screen.getByRole('listbox', { name: /mention/i })).toBeTruthy()
    expect(search).toHaveBeenLastCalledWith('al', expect.any(AbortSignal))
    // An @ Escaped and then pasted over with another name at the same offset is a new trigger too.
    press({ key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    setText('x\n@bo')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(search).toHaveBeenLastCalledWith('bo', expect.any(AbortSignal))
    expect(screen.getByRole('listbox')).toBeTruthy()
  })

  it(': inserts the Unicode character; a time never opens it', async () => {
    vi.useFakeTimers()
    const emoji = { search: vi.fn(async () => [{ emoji: '😄', name: 'smile' }]) }
    renderWithProviders(<Host emoji={emoji} />)
    setText('at 10:30')
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    expect(emoji.search).not.toHaveBeenCalled()
    setText('ok :sm')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    press({ key: 'Enter' })
    expect(box().value).toBe('ok 😄')
  })

  it('/ reference hands over to the @ menu', async () => {
    vi.useFakeTimers()
    const search = vi.fn(async (_q: string, _s: AbortSignal) => people)
    renderWithProviders(<Host mentions={provider(search)} />)
    setText('/ref')
    press({ key: 'Enter' })
    expect(box().value).toBe('@')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(search).toHaveBeenCalledWith('', expect.any(AbortSignal))
  })
})

describe('templates', () => {
  const list = [{ id: 'a', title: 'Weekly note' }]
  it('inserts a chosen template as text in place of the command, and Escape keeps the draft', async () => {
    const templates: TemplateProvider = { list: vi.fn(async () => list), load: vi.fn(async () => '# Weekly\n\n- item') }
    renderWithProviders(<Host templates={templates} submit="mod-enter" />)
    setText('keep this\n/template')
    press({ key: 'Enter' })
    await waitFor(() => expect(screen.getByRole('option', { name: 'Weekly note' })).toBeTruthy())
    expect(box().value).toBe('keep this\n/template')
    press({ key: 'Enter' })
    await waitFor(() => expect(box().value).toBe('keep this\n# Weekly\n\n- item'))
    // No blank to fill in this one: the writing starts where the template does (CC-25).
    expect(box().selectionStart).toBe('keep this\n'.length)
    expect(templates.load).toHaveBeenCalledWith('a', expect.any(AbortSignal))
    setText('draft\n/template')
    press({ key: 'Enter' })
    await waitFor(() => screen.getByRole('option', { name: 'Weekly note' }))
    press({ key: 'Escape' })
    expect(box().value).toBe('draft\n/template')
  })

  it('with no templates the menu says how to make one (CC-25)', async () => {
    renderWithProviders(<Host templates={{ list: async () => [], load: async () => '' }} submit="mod-enter" />)
    setText('/template')
    press({ key: 'Enter' })
    expect(await screen.findByText(/No templates yet\. Make one from a document’s More menu/)).toBeTruthy()
  })

  it('a template that arrives after the writer typed goes where the command is now, and nothing is overwritten', async () => {
    let arrive: (text: string) => void = () => undefined
    const templates: TemplateProvider = { list: async () => list, load: () => new Promise<string>((resolve) => { arrive = resolve }) }
    renderWithProviders(<Host templates={templates} submit="mod-enter" />)
    setText('keep\n/template')
    press({ key: 'Enter' })
    await waitFor(() => screen.getByRole('option', { name: 'Weekly note' }))
    press({ key: 'Enter' })
    setText('typed meanwhile, keep\n/template')
    await act(async () => arrive('# Weekly'))
    expect(box().value).toBe('typed meanwhile, keep\n# Weekly')
  })

  it('takes no hidden reference and no file link of the template along, and says so', async () => {
    const body = `# W\n\n[restricted](penfii:restricted/AbC123_-xyz) and ![shot](penfii:file/${ALICE}) and [f](penfii:file/${ALICE}) end`
    const templates: TemplateProvider = { list: async () => list, load: async () => body }
    renderWithProviders(<Host templates={templates} submit="mod-enter" />)
    setText('/template')
    press({ key: 'Enter' })
    await waitFor(() => screen.getByRole('option', { name: 'Weekly note' }))
    press({ key: 'Enter' })
    await waitFor(() => expect(box().value).toBe('# W\n\n and  and  end'))
    expect(screen.getByText(/3 hidden reference/)).toBeTruthy()
  })

  it('a template that cannot be loaded says so and keeps what was written', async () => {
    const templates: TemplateProvider = { list: async () => list, load: async () => { throw new Error('no') } }
    renderWithProviders(<Host templates={templates} />)
    setText('abc\n/template')
    press({ key: 'Enter' })
    await waitFor(() => screen.getByRole('option', { name: 'Weekly note' }))
    press({ key: 'Enter' })
    await waitFor(() => expect(screen.getByText(/Could not load the template/)).toBeTruthy())
    expect(box().value).toBe('abc\n/template')
  })
})

describe('Write and Preview', () => {
  it('switches without changing, saving or sending, and brings back the selection and scroll', () => {
    const onChange = vi.fn()
    const onSubmit = vi.fn()
    renderWithProviders(<Host initial="one two three" onChange={onChange} onSubmit={onSubmit} />)
    box().focus()
    box().setSelectionRange(4, 7)
    box().scrollTop = 33
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByTestId('rendered').textContent).toBe('ONE TWO THREE')
    expect(box().hidden).toBe(true)
    fireEvent.click(screen.getByRole('tab', { name: 'Write' }))
    expect([box().selectionStart, box().selectionEnd]).toEqual([4, 7])
    expect(box().scrollTop).toBe(33)
    expect(onChange).not.toHaveBeenCalled()
    expect(onSubmit).not.toHaveBeenCalled()
  })
  it('Enter in Preview does not send in chat mode: not on the tab, not in the rendered text', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host initial="ready to send" onSubmit={onSubmit} />)
    const preview = screen.getByRole('tab', { name: 'Preview' })
    fireEvent.click(preview)
    preview.focus()
    fireEvent.keyDown(preview, { key: 'Enter' })
    fireEvent.keyDown(screen.getByTestId('rendered'), { key: 'Enter' })
    fireEvent.keyDown(preview, { key: 'Enter', ctrlKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(box().value).toBe('ready to send')
  })
  it('Enter on a link in the Preview follows the link, and sends nothing', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host initial="[a link](https://example.com)" onSubmit={onSubmit} renderPreview={() => <a href="https://example.com">a link</a>} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    const link = screen.getByRole('link', { name: 'a link' })
    link.focus()
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    link.dispatchEvent(enter)
    fireEvent.keyDown(link, { key: 'Enter', ctrlKey: true })
    expect(onSubmit).not.toHaveBeenCalled()
    // The editor does not take the key: the browser's own action (opening the link) is left alone.
    expect(enter.defaultPrevented).toBe(false)
  })
  it('the arrow keys, Home and End select a tab and move the focus to it', () => {
    renderWithProviders(<Host initial="**a**" />)
    const write = screen.getByRole('tab', { name: 'Write' })
    const preview = screen.getByRole('tab', { name: 'Preview' })
    write.focus()
    fireEvent.keyDown(write, { key: 'ArrowRight' })
    expect(preview.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(preview)
    expect([write.tabIndex, preview.tabIndex]).toEqual([-1, 0])
    fireEvent.keyDown(preview, { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(write)
    fireEvent.keyDown(write, { key: 'End' })
    expect(document.activeElement).toBe(preview)
    fireEvent.keyDown(preview, { key: 'Home' })
    expect(document.activeElement).toBe(write)
    expect(write.getAttribute('aria-selected')).toBe('true')
  })

  it('the editor is not a reading body: .md-body is only the rendered Markdown (reader styles and reading selectors)', () => {
    renderWithProviders(<Host initial="text" />)
    const editor = document.querySelector('.md-editor')!
    expect(editor.querySelector('.md-body')).toBeNull()
    expect(editor.querySelector('.md-editor-body textarea')).toBe(box())
  })

  it('an empty text says there is nothing to preview; the toolbar is off while previewing', () => {
    renderWithProviders(<Host />)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByText('Nothing to preview.')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Bold' }) as HTMLButtonElement).disabled).toBe(true)
  })
  it('the preview gets the context of the writing place', () => {
    const renderPreview = vi.fn(() => <p>x</p>)
    renderWithProviders(<Host initial="a" context="doc" renderPreview={renderPreview} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(renderPreview).toHaveBeenCalledWith('a', 'document')
    cleanup()
    const chat = vi.fn(() => <p>x</p>)
    renderWithProviders(<Host initial="a" context="thread" renderPreview={chat} />)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(chat).toHaveBeenCalledWith('a', 'conversation')
  })
})

describe('toolbar', () => {
  it('a short box starts as one line with attach, Format, emoji and send in one row, in the order of the Tab key (M47)', () => {
    const files: FileProvider = { canAttach: true, upload: vi.fn() }
    renderWithProviders(<Host toolbar="compact" files={files} send={<button type="button">Send</button>} />)
    expect(box().rows).toBe(1)
    expect(box().style.maxHeight).toBe('40dvh')
    // Folded: no tabs, no toolbar; the row holds the rest.
    expect(screen.queryByRole('tab', { name: 'Preview' })).toBeNull()
    expect(screen.getByRole('toolbar', { hidden: true }).closest('[hidden]')).not.toBeNull()
    const order = [box(), ...document.querySelectorAll('.md-row-tools button')].map((el) => el.getAttribute('aria-label') ?? el.textContent)
    expect(order).toEqual(['Message', 'Attach a file', 'Format', 'Emoji', 'Send'])
    const format = screen.getByRole('button', { name: 'Format' })
    expect(format.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(format)
    expect(format.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('tab', { name: 'Preview' })).toBeTruthy()
    expect(screen.getByRole('toolbar').closest('[hidden]')).toBeNull()
    // Attach and emoji live in the row only, not twice.
    expect(screen.getByRole('toolbar').querySelector('[aria-label="Attach a file"], [aria-label="Emoji"]')).toBeNull()
  })

  it('remembers Format for every short box: the ones on screen follow, and a new one opens the same way (M47)', () => {
    const { unmount } = renderWithProviders(<><Host toolbar="compact" label="One" /><Host toolbar="compact" label="Two" /></>)
    fireEvent.click(screen.getAllByRole('button', { name: 'Format' })[0]!)
    expect(screen.getAllByRole('button', { name: 'Format' }).map((b) => b.getAttribute('aria-expanded'))).toEqual(['true', 'true'])
    unmount()
    renderWithProviders(<Host toolbar="compact" />)
    expect(screen.getByRole('button', { name: 'Format' }).getAttribute('aria-expanded')).toBe('true')
    // A full editor (a Doc, a description) always shows its toolbar and has no Format button.
    cleanup()
    renderWithProviders(<Host toolbar="full" />)
    expect(screen.queryByRole('button', { name: 'Format' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Preview' })).toBeTruthy()
  })

  it('goes back to Write when Format is folded during Preview, and keeps the text (M47)', () => {
    renderWithProviders(<Host toolbar="compact" initial="**hi**" />)
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(screen.getByTestId('rendered')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Format' }))
    expect(box().hidden).toBe(false)
    expect(box().value).toBe('**hi**')
  })

  it('ArrowUp in an empty box asks the host (CC-27), never with text, a menu or an input method composing', () => {
    const onEmptyArrowUp = vi.fn(() => true)
    renderWithProviders(<Host toolbar="compact" onEmptyArrowUp={onEmptyArrowUp} />)
    press({ key: 'ArrowUp', keyCode: 229 })
    expect(onEmptyArrowUp).not.toHaveBeenCalled()
    press({ key: 'ArrowUp', shiftKey: true })
    expect(onEmptyArrowUp).not.toHaveBeenCalled()
    press({ key: 'ArrowUp' })
    expect(onEmptyArrowUp).toHaveBeenCalledTimes(1)
    setText('x')
    press({ key: 'ArrowUp' })
    expect(onEmptyArrowUp).toHaveBeenCalledTimes(1)
  })

  it('keeps every function reachable on a narrow width through a More menu', () => {
    const original = globalThis.ResizeObserver
    class Narrow {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.callback([{ contentRect: { width: 130 }, target } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver) }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', Narrow)
    Element.prototype.getBoundingClientRect = () => ({ width: 130, height: 30, top: 0, left: 0, right: 130, bottom: 30, x: 0, y: 0, toJSON: () => ({}) })
    renderWithProviders(<Host />)
    const more = screen.getByRole('button', { name: 'More' })
    expect(screen.queryByRole('button', { name: 'Table' })).toBeNull()
    fireEvent.click(more)
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: /Table/ })
    fireEvent.click(item)
    expect(box().value).toContain('| Column 1 |')
    vi.stubGlobal('ResizeObserver', original)
  })
})

describe('files', () => {
  const file = new File(['x'], 'pic.png', { type: 'image/png' })
  const provider = (upload: FileProvider['upload'], canAttach: FileProvider['canAttach'] = true): FileProvider => ({ canAttach, upload })

  it('paste uploads, shows progress, and inserts the file link in the contract form only when it finished', async () => {
    let finish: (value: UploadResult) => void = () => undefined
    let progress: (ratio: number) => void = () => undefined
    const upload = vi.fn<FileProvider['upload']>((_f, control) => new Promise<UploadResult>((resolve) => { finish = resolve; progress = control.onProgress }))
    const summary = vi.fn()
    renderWithProviders(<Host files={provider(upload)} onUploadsChange={summary} initial="see " />)
    box().setSelectionRange(4, 4)
    fireEvent.paste(box(), { clipboardData: { files: [file], getData: () => '' } })
    expect(screen.getByText('Uploading')).toBeTruthy()
    expect(summary).toHaveBeenLastCalledWith({ uploading: 1, failed: 0 })
    act(() => progress(0.5))
    expect(screen.getByRole('progressbar', { name: 'pic.png' }).getAttribute('value')).toBe('0.5')
    expect(box().value).toBe('see ')
    await act(async () => finish({ id: ALICE, name: 'pic.png', kind: 'image' }))
    expect(box().value).toBe(`see\n\n![pic.png](penfii:file/${ALICE})\n\n`)
    expect(screen.queryByText('Uploading')).toBeNull()
    expect(summary).toHaveBeenLastCalledWith({ uploading: 0, failed: 0 })
  })

  it('a file that finishes while text is selected is put next to the selection, never over it', async () => {
    let finish: (value: UploadResult) => void = () => undefined
    const upload = vi.fn<FileProvider['upload']>(() => new Promise<UploadResult>((resolve) => { finish = resolve }))
    renderWithProviders(<Host files={provider(upload)} initial="see docs" />)
    box().setSelectionRange(8, 8)
    fireEvent.paste(box(), { clipboardData: { files: [file], getData: () => '' } })
    box().setSelectionRange(0, 3)
    await act(async () => finish({ id: ALICE, name: 'pic.png', kind: 'image' }))
    expect(box().value).toBe(`see\n\n![pic.png](penfii:file/${ALICE})\n\ndocs`)
  })

  it('files chosen together are written in the order chosen, whichever finishes first, and the focus comes back to the text (CC-24)', async () => {
    const finish: Record<string, (value: UploadResult) => void> = {}
    const upload = vi.fn<FileProvider['upload']>((f) => new Promise<UploadResult>((resolve) => { finish[f.name] = resolve }))
    renderWithProviders(<Host files={provider(upload)} initial="" />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const notes = new File(['n'], 'notes.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file, notes] } })
    expect(document.activeElement).toBe(box())
    const OTHER = TICKET
    await act(async () => finish['notes.txt']!({ id: OTHER, name: 'notes.txt', kind: 'file' }))
    expect(box().value).toBe('')
    await act(async () => finish['pic.png']!({ id: ALICE, name: 'pic.png', kind: 'image' }))
    expect(box().value).toBe(`![pic.png](penfii:file/${ALICE})\n\n[notes.txt](penfii:file/${OTHER}) `)
  })

  it('a paste that carries text as well as a picture inserts the text and uploads nothing', () => {
    const upload = vi.fn()
    renderWithProviders(<Host files={provider(upload)} />)
    const data = { files: [file], getData: (type: string) => (type === 'text/plain' ? 'a\tb' : '') }
    expect(fireEvent.paste(box(), { clipboardData: data })).toBe(true) // not cancelled: the browser inserts the text
    expect(upload).not.toHaveBeenCalled()
  })

  it('an empty file is named as the reason, is not sent, and can only be removed', async () => {
    const upload = vi.fn()
    const summary = vi.fn()
    renderWithProviders(<Host files={provider(upload)} onUploadsChange={summary} />)
    fireEvent.drop(box(), { dataTransfer: { files: [new File([], 'empty.txt')], types: ['Files'] } })
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This file is empty. Upload a file with content.'))
    expect(upload).not.toHaveBeenCalled()
    expect(summary).toHaveBeenLastCalledWith({ uploading: 0, failed: 1 })
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove file: empty.txt' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('an empty file chosen with others holds none of them back, and they keep the order chosen', async () => {
    const finish: Record<string, (value: UploadResult) => void> = {}
    const upload = vi.fn<FileProvider['upload']>((f) => new Promise<UploadResult>((resolve) => { finish[f.name] = resolve }))
    renderWithProviders(<Host files={provider(upload)} initial="" />)
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const notes = new File(['n'], 'notes.txt', { type: 'text/plain' })
    const empty = () => new File([], 'empty.txt')
    fireEvent.change(input, { target: { files: [empty(), file] } })
    await act(async () => finish['pic.png']!({ id: ALICE, name: 'pic.png', kind: 'image' }))
    expect(box().value).toBe(`![pic.png](penfii:file/${ALICE})\n\n`)

    fireEvent.change(box(), { target: { value: '' } })
    fireEvent.change(input, { target: { files: [file, empty(), notes] } })
    await act(async () => finish['notes.txt']!({ id: TICKET, name: 'notes.txt', kind: 'file' }))
    expect(box().value).toBe('')
    await act(async () => finish['pic.png']!({ id: ALICE, name: 'pic.png', kind: 'image' }))
    expect(box().value).toBe(`![pic.png](penfii:file/${ALICE})\n\n[notes.txt](penfii:file/${TICKET}) `)
    expect(upload).toHaveBeenCalledTimes(3)
  })

  it('a failure offers retry and remove; cancel aborts the request', async () => {
    const upload = vi.fn<FileProvider['upload']>().mockRejectedValueOnce(new Error('The upload did not finish. Check your connection and retry.'))
    renderWithProviders(<Host files={provider(upload)} />)
    fireEvent.drop(box(), { dataTransfer: { files: [file], types: ['Files'] } })
    // The same alert, retry and remove as a message's or comment's tray (C-2b).
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The upload did not finish. Check your connection and retry.'))
    expect(screen.getByRole('button', { name: 'Remove file: pic.png' })).toBeTruthy()
    upload.mockImplementationOnce(() => new Promise(() => undefined))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(screen.getByText('Uploading')).toBeTruthy()
    const signal = upload.mock.calls.at(-1)![1].signal
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(signal.aborted).toBe(true)
    expect(screen.queryByText('Uploading')).toBeNull()
    expect(box().value).toBe('')
  })

  it('a target that cannot take files says why and starts nothing', () => {
    const upload = vi.fn()
    renderWithProviders(<Host files={provider(upload, { reason: 'This channel is read only' })} />)
    fireEvent.paste(box(), { clipboardData: { files: [file], getData: () => '' } })
    expect(screen.getByText('This channel is read only')).toBeTruthy()
    expect(upload).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Attach a file' }).getAttribute('aria-disabled')).toBe('true')
  })

  it('finishing while the Preview is open inserts at the saved caret', async () => {
    let finish: (value: UploadResult) => void = () => undefined
    const upload = vi.fn<FileProvider['upload']>(() => new Promise((resolve) => { finish = resolve }))
    renderWithProviders(<Host files={provider(upload)} initial="ab" />)
    box().setSelectionRange(1, 1)
    fireEvent.paste(box(), { clipboardData: { files: [file], getData: () => '' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    await act(async () => finish({ id: ALICE, name: 'a[1].pdf', kind: 'file' }))
    expect(box().value).toBe(`a [a\\[1\\].pdf](penfii:file/${ALICE}) b`)
  })
})

describe('over the limit', () => {
  it('says how far over the byte limit the text is; the host still validates', () => {
    renderWithProviders(<Host initial="한글한글" maxBytes={5} />)
    expect(screen.getByText('12 / 5 bytes')).toBeTruthy()
  })
})

describe('restricted references (CONTRACT.md 4)', () => {
  it('Backspace and Delete next to a token remove all of it, in one step', () => {
    renderWithProviders(<Host initial={`a ${TOKEN_LINK} b`} submit="mod-enter" />)
    box().setSelectionRange(2 + TOKEN_LINK.length, 2 + TOKEN_LINK.length)
    expect(press({ key: 'Backspace' })).toBe(false)
    expect(box().value).toBe('a  b')
    cleanup()
    renderWithProviders(<Host initial={`a ${TOKEN_LINK} b`} submit="mod-enter" />)
    box().setSelectionRange(2, 2)
    press({ key: 'Delete' })
    expect(box().value).toBe('a  b')
  })

  it('a caret or a range never ends inside a token', () => {
    renderWithProviders(<Host initial={`a ${TOKEN_LINK} b`} />)
    box().focus()
    box().setSelectionRange(10, 10)
    fireEvent(document, new Event('selectionchange'))
    expect([10 === box().selectionStart, box().selectionStart === 2 || box().selectionStart === 2 + TOKEN_LINK.length]).toEqual([false, true])
    box().setSelectionRange(5, 8)
    fireEvent(document, new Event('selectionchange'))
    expect([box().selectionStart, box().selectionEnd]).toEqual([2, 2 + TOKEN_LINK.length])
  })

  it('text dropped into a token lands beside it, not inside', () => {
    renderWithProviders(<Host initial={`a ${TOKEN_LINK} b`} />)
    box().focus()
    box().setSelectionRange(8, 8)
    fireEvent(box(), new InputEvent('beforeinput', { inputType: 'insertFromDrop', cancelable: true }))
    expect([2, 2 + TOKEN_LINK.length]).toContain(box().selectionStart)
    expect(box().selectionStart).toBe(box().selectionEnd)
  })

  it('a token is moved whole, never composed from the text around it, and the text is never rewritten', () => {
    const onChange = vi.fn()
    renderWithProviders(<Host initial={`x ${TOKEN_LINK}`} onChange={onChange} />)
    expect(box().value).toBe(`x ${TOKEN_LINK}`)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('M63: after someone saved first it offers re-applying, and dropping my text only when asked once more', async () => {
    const merged = { text: 'merged', conflicts: 1, dropped: 2 }
    const onReapply = vi.fn(() => merged)
    const onDiscard = vi.fn()
    renderWithProviders(<Host conflict={{ onReapply, onDiscard }} />)
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('What you wrote is still here')
    // UI-4 P-1: the reason is where the person is, not only above a long text.
    expect(document.activeElement).toBe(alert)
    fireEvent.click(within(alert).getByRole('button', { name: 'Discard my changes…' }))
    expect(onDiscard).not.toHaveBeenCalled()
    const confirm = within(alert).getByRole('button', { name: 'Discard my changes and load the latest' })
    expect(document.activeElement).toBe(confirm)
    fireEvent.click(within(alert).getByRole('button', { name: 'Go back' }))
    expect(onDiscard).not.toHaveBeenCalled()
    fireEvent.click(within(alert).getByRole('button', { name: 'Re-apply on the latest' }))
    expect(onReapply).toHaveBeenCalledTimes(1)
    // What the merge did is said: the parts to settle and the references it could not carry.
    expect(await screen.findByText(/1 overlapping part\(s\) are marked/)).toBeTruthy()
    expect(screen.getByText(/2 hidden reference\(s\) could not be carried/)).toBeTruthy()
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Discard my changes…' }))
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Discard my changes and load the latest' }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
  })

  it('keeps saying the marked lines must be settled while they are in the text', () => {
    renderWithProviders(<Host initial={'a\n<<<<<<< mine\nb\n=======\nc\n>>>>>>> latest'} />)
    expect(screen.getByText(/Settle the marked parts before saving/)).toBeTruthy()
  })

  it('puts that warning above the text, with the tools that stay on screen, and above a folded short box too', () => {
    const stale = { onReapply: vi.fn(() => null), onDiscard: vi.fn() }
    const { unmount } = renderWithProviders(<Host conflict={stale} />)
    const before = (alert: Element) => alert.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING
    expect(screen.getByRole('alert').closest('.md-top')).not.toBeNull()
    expect(before(screen.getByRole('alert'))).toBeTruthy()
    unmount()
    renderWithProviders(<Host toolbar="compact" conflict={stale} />)
    expect(screen.getByRole('alert').closest('[hidden]')).toBeNull()
    expect(before(screen.getByRole('alert'))).toBeTruthy()
  })
})

describe('lists and Tab', () => {
  const people: Candidate[] = [{ id: ALICE, kind: 'USER', label: 'Alice' }]
  const provider = (search: MentionProvider['search']): MentionProvider => ({ search })
  it('Enter in a list item goes on with the marker, in mod-enter mode, as one edit', () => {
    const exec = vi.fn(() => false)
    ;(document as unknown as { execCommand: unknown }).execCommand = exec
    renderWithProviders(<Host initial="- one" submit="mod-enter" />)
    box().setSelectionRange(5, 5)
    expect(press({ key: 'Enter' })).toBe(false)
    expect(box().value).toBe('- one\n- ')
    expect(box().selectionStart).toBe(8)
    expect(exec).toHaveBeenCalledTimes(1)
    delete (document as unknown as { execCommand?: unknown }).execCommand
  })
  it('an empty item ends the list; a numbered list counts on', () => {
    renderWithProviders(<Host initial={'1. a\n2. '} submit="mod-enter" />)
    box().setSelectionRange(8, 8)
    press({ key: 'Enter' })
    expect(box().value).toBe('1. a\n')
    cleanup()
    renderWithProviders(<Host initial="1. a" submit="mod-enter" />)
    box().setSelectionRange(4, 4)
    press({ key: 'Enter' })
    expect(box().value).toBe('1. a\n2. ')
  })
  it('in chat mode a plain Enter still sends, and in multi-line mode it continues the list', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host initial="- a" submit="enter" onSubmit={onSubmit} />)
    box().setSelectionRange(3, 3)
    press({ key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(box().value).toBe('- a')
    cleanup()
    renderWithProviders(<Host initial="a" submit="enter" onSubmit={onSubmit} />)
    box().setSelectionRange(1, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Bulleted list' }))
    expect(box().value).toBe('- a')
    box().setSelectionRange(3, 3)
    press({ key: 'Enter' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(box().value.endsWith('\n- ')).toBe(true)
  })
  it('in chat a typed list start turns on multi-line: Enter goes on with the list and ends it on an empty item (M41, CA-14)', () => {
    for (const start of ['- ', '1. ', '- [ ] ', '* ']) {
      const onSubmit = vi.fn()
      renderWithProviders(<Host initial="" submit="enter" onSubmit={onSubmit} />)
      setText(start)
      expect(screen.getByText(/Multi-line/)).toBeTruthy()
      type('a')
      expect(press({ key: 'Enter' })).toBe(false)
      expect(onSubmit).not.toHaveBeenCalled()
      expect(box().value).toBe(`${start}a\n${start === '1. ' ? '2. ' : start}`)
      press({ key: 'Enter' })
      expect(onSubmit).not.toHaveBeenCalled()
      expect(box().value).toBe(`${start}a\n`)
      cleanup()
    }
    // Words that only look like a list in the middle of a line, or a dash with no space yet, do not.
    renderWithProviders(<Host initial="" submit="enter" />)
    setText('a - ')
    setText('-')
    expect(screen.queryByText(/Multi-line/)).toBeNull()
  })
  it('Shift+Enter in a Doc body writes a line break that stays a line break; Enter is unchanged (M40, CC-09)', () => {
    renderWithProviders(<Host initial="첫 줄" context="doc" submit="mod-enter" />)
    box().setSelectionRange(3, 3)
    expect(press({ key: 'Enter', shiftKey: true })).toBe(false)
    expect(box().value).toBe('첫 줄\\\n')
    expect(box().selectionStart).toBe(5)
    // On an empty line, or in code, it is a plain newline (a backslash there would be a character).
    setText('a\n', 2)
    expect(press({ key: 'Enter', shiftKey: true })).toBe(true)
    setText('```\ncode', 8)
    expect(press({ key: 'Enter', shiftKey: true })).toBe(true)
  })
  it('Shift+Enter in chat stays the browser newline', () => {
    renderWithProviders(<Host initial="- a" submit="enter" />)
    box().setSelectionRange(3, 3)
    expect(press({ key: 'Enter', shiftKey: true })).toBe(true)
    expect(box().value).toBe('- a')
  })
  it('Tab indents and Shift+Tab outdents a list item; Tab outside a list is the browser\'s', () => {
    renderWithProviders(<Host initial="- a" submit="mod-enter" />)
    box().setSelectionRange(3, 3)
    expect(press({ key: 'Tab' })).toBe(false)
    expect(box().value).toBe('  - a')
    expect(press({ key: 'Tab', shiftKey: true })).toBe(false)
    expect(box().value).toBe('- a')
    cleanup()
    renderWithProviders(<Host initial="plain" submit="mod-enter" />)
    expect(press({ key: 'Tab' })).toBe(true)
  })
  it('Escape then Tab leaves the field even inside a list', () => {
    renderWithProviders(<Host initial="- a" submit="mod-enter" />)
    box().setSelectionRange(3, 3)
    press({ key: 'Escape' })
    expect(press({ key: 'Tab' })).toBe(true)
    expect(box().value).toBe('- a')
    expect(press({ key: 'Tab' })).toBe(false)
  })
  it('Tab still picks a menu row', async () => {
    vi.useFakeTimers()
    renderWithProviders(<Host initial="- " submit="mod-enter" mentions={provider(async () => people)} />)
    setText('- @al')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    press({ key: 'Tab' })
    expect(screen.getByTestId('stored').textContent).toBe(`- [@](penfii:user/${ALICE}) `)
  })
  it('no list continuation while an input method composes', () => {
    renderWithProviders(<Host initial="- a" submit="mod-enter" />)
    box().setSelectionRange(3, 3)
    expect(press({ key: 'Enter', isComposing: true })).toBe(true)
    expect(box().value).toBe('- a')
  })
})

describe('Korean input method composition (compositionstart / compositionend)', () => {
  const people: Candidate[] = [{ id: ALICE, kind: 'USER', label: '김앨리스' }]
  const compose = (text: string) => {
    // What a browser does while an input method composes: the text changes inside one composition and every key is the IME's.
    fireEvent.compositionStart(box())
    type(text)
    fireEvent.compositionUpdate(box(), { data: text })
  }

  it('Enter during a composition neither sends nor breaks the line; Enter after it sends once', () => {
    const onSubmit = vi.fn()
    renderWithProviders(<Host onSubmit={onSubmit} />)
    compose('안녕')
    expect(press({ key: 'Enter', isComposing: true, keyCode: 229 })).toBe(true)
    fireEvent.compositionEnd(box(), { data: '안녕' })
    // Safari: the committing Enter arrives after compositionend, not composing any more but still keyCode 229.
    expect(press({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(box().value).toBe('안녕')
    expect(press({ key: 'Enter', keyCode: 13 })).toBe(false)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('the @ menu follows the composed query but picks nothing until the composition ends', async () => {
    vi.useFakeTimers()
    const search = vi.fn(async (_q: string, _s: AbortSignal) => people)
    const onSubmit = vi.fn()
    renderWithProviders(<Host mentions={{ search }} onSubmit={onSubmit} />)
    setText('@')
    compose('김')
    await act(async () => { await vi.advanceTimersByTimeAsync(160) })
    expect(search).toHaveBeenLastCalledWith('김', expect.any(AbortSignal))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['김앨리스'])
    // The candidate-picking keys of the IME are its own: no pick, no Tab completion, no send, the menu stays.
    expect(press({ key: 'Enter', isComposing: true, keyCode: 229 })).toBe(true)
    expect(press({ key: 'Tab', isComposing: true, keyCode: 229 })).toBe(true)
    expect(press({ key: 'ArrowDown', isComposing: true, keyCode: 229 })).toBe(true)
    expect(box().value).toBe('@김')
    expect(screen.getByRole('listbox')).toBeTruthy()
    fireEvent.compositionEnd(box(), { data: '김' })
    expect(press({ key: 'Enter', keyCode: 229 })).toBe(true)
    expect(box().value).toBe('@김')
    expect(press({ key: 'Enter', keyCode: 13 })).toBe(false)
    expect(screen.getByTestId('stored').textContent).toBe(`[@](penfii:user/${ALICE}) `)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('a slash command is not run and a list is not continued mid-composition', () => {
    renderWithProviders(<Host submit="mod-enter" initial="- 가" />)
    box().setSelectionRange(3, 3)
    compose('나')
    expect(press({ key: 'Enter', isComposing: true, keyCode: 229 })).toBe(true)
    fireEvent.compositionEnd(box(), { data: '나' })
    expect(box().value).toBe('- 가나')
    setText('/표')
    fireEvent.compositionStart(box())
    expect(press({ key: 'Enter', isComposing: true, keyCode: 229 })).toBe(true)
    fireEvent.compositionEnd(box(), { data: '표' })
    expect(box().value).toBe('/표')
  })

  it('the caret is not moved out of a restricted reference while composing, only after', () => {
    renderWithProviders(<Host initial={`a ${TOKEN_LINK} b`} />)
    box().focus()
    fireEvent.compositionStart(box())
    box().setSelectionRange(10, 10)
    fireEvent(document, new Event('selectionchange'))
    expect(box().selectionStart).toBe(10)
    fireEvent.compositionEnd(box(), { data: '' })
    fireEvent(document, new Event('selectionchange'))
    expect([2, 2 + TOKEN_LINK.length]).toContain(box().selectionStart)
  })
})

describe('More menu and shortcut help (narrow and touch screens)', () => {
  function narrow() {
    class Narrow {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.callback([{ contentRect: { width: 130 }, target } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver) }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', Narrow)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ width: 130, height: 30, top: 0, left: 0, right: 130, bottom: 30, x: 0, y: 0, toJSON: () => ({}) })
  }
  afterEach(() => vi.unstubAllGlobals())

  it('More takes the focus, arrows move in it, Escape gives the focus back, a press outside closes it', () => {
    narrow()
    renderWithProviders(<Host />)
    const more = screen.getByRole('button', { name: 'More' })
    fireEvent.click(more)
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem')
    expect(items.length).toBeGreaterThan(2)
    expect(document.activeElement).toBe(items[0])
    fireEvent.keyDown(items[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(items[1], { key: 'ArrowUp' })
    fireEvent.keyDown(items[0], { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items.at(-1))
    fireEvent.keyDown(items.at(-1)!, { key: 'Home' })
    expect(document.activeElement).toBe(items[0])
    const onPanelKey = vi.fn()
    document.addEventListener('keydown', onPanelKey)
    fireEvent.keyDown(items[0], { key: 'Escape' })
    document.removeEventListener('keydown', onPanelKey)
    expect(onPanelKey).not.toHaveBeenCalled()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(more)
    fireEvent.click(more)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('a touch screen counts 44px buttons, so the tools that do not fit are in More and none is cut off', () => {
    narrow()
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({ matches: query === '(pointer: coarse)', media: query, onchange: null, addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false }))
    renderWithProviders(<Host />)
    const toolbar = screen.getByRole('toolbar')
    // 130px: More plus floor((130 - 46) / 46) = 1, at least 3 tools.
    expect(within(toolbar).getAllByRole('button').filter((b) => b.getAttribute('aria-haspopup') !== 'menu').length).toBe(3)
  })

  it('opens the shortcut help at the editor section, from the toolbar or from More, also while previewing', async () => {
    renderWithProviders(<ShortcutHelpProvider><Host /></ShortcutHelpProvider>)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    const help = screen.getByRole('button', { name: 'Keyboard shortcuts' })
    expect((help as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(help)
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Editor'))
    const dialog = document.querySelector('dialog')!
    // The help lists what this editor does: no underline (Markdown has none), and the list and quote chords it has.
    expect(dialog.textContent).not.toContain('Underline')
    for (const name of ['Quote', 'Bulleted list', 'Numbered list', 'Code block', 'Bold']) expect(dialog.textContent).toContain(name)
  })

  it('on a narrow toolbar, More offers the shortcut help while previewing, and only that', async () => {
    const original = globalThis.ResizeObserver
    class Narrow {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.callback([{ contentRect: { width: 130 }, target } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver) }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', Narrow)
    const rect = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = () => ({ width: 130, height: 30, top: 0, left: 0, right: 130, bottom: 30, x: 0, y: 0, toJSON: () => ({}) })
    try {
      renderWithProviders(<ShortcutHelpProvider><Host /></ShortcutHelpProvider>)
      expect(screen.queryByRole('button', { name: 'Keyboard shortcuts' })).toBeNull()
      fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
      const more = screen.getByRole('button', { name: 'More' }) as HTMLButtonElement
      expect(more.disabled).toBe(false)
      fireEvent.click(more)
      expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual(['? Keyboard shortcuts'])
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Keyboard shortcuts/ }))
      await waitFor(() => expect(document.activeElement?.textContent).toBe('Editor'))
    } finally {
      Element.prototype.getBoundingClientRect = rect
      vi.stubGlobal('ResizeObserver', original)
    }
  })
  it('on a narrow toolbar, More offers the shortcut help on a disabled editor too, and only that', async () => {
    const original = globalThis.ResizeObserver
    class Narrow {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) { this.callback([{ contentRect: { width: 130 }, target } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver) }
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal('ResizeObserver', Narrow)
    const rect = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = () => ({ width: 130, height: 30, top: 0, left: 0, right: 130, bottom: 30, x: 0, y: 0, toJSON: () => ({}) })
    try {
      renderWithProviders(<ShortcutHelpProvider><Host disabled /></ShortcutHelpProvider>)
      expect(screen.queryByRole('button', { name: 'Keyboard shortcuts' })).toBeNull()
      const more = screen.getByRole('button', { name: 'More' }) as HTMLButtonElement
      expect(more.disabled).toBe(false)
      fireEvent.click(more)
      expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent?.trim())).toEqual(['? Keyboard shortcuts'])
      fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Keyboard shortcuts/ }))
      await waitFor(() => expect(document.activeElement?.textContent).toBe('Editor'))
    } finally {
      Element.prototype.getBoundingClientRect = rect
      vi.stubGlobal('ResizeObserver', original)
    }
  })

  it('has no shortcut help item where there is no help to open', () => {
    renderWithProviders(<Host />)
    expect(screen.queryByRole('button', { name: 'Keyboard shortcuts' })).toBeNull()
  })
})

describe('where the writing starts', () => {
  it('puts the caret at the asked place with the focus, and keeps it there after Preview and back', async () => {
    renderWithProviders(<Host initial={'one\ntwo\nthree'} initialCaret={{ offset: 4 }} />)
    const area = screen.getByRole<HTMLTextAreaElement>('textbox')
    expect(document.activeElement).toBe(area)
    expect([area.selectionStart, area.selectionEnd]).toEqual([4, 4])
    fireEvent.click(screen.getByRole('tab', { name: /미리보기|Preview/ }))
    fireEvent.click(screen.getByRole('tab', { name: /작성|Write/ }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox')))
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').selectionStart).toBe(4)
  })
})

describe('a growing box', () => {
  it('can be capped by its host and starts at its rows', () => {
    renderWithProviders(<Host initial="x" rows={1} grow={{ maxHeight: '40dvh' }} />)
    const area = screen.getByRole<HTMLTextAreaElement>('textbox')
    expect(area.rows).toBe(1)
    expect(area.style.maxHeight).toBe('40dvh')
    expect(area.closest('.md-editor')?.hasAttribute('data-grow')).toBe(true)
  })
})

describe('the emoji menu', () => {
  it('is offered in an editor whose host gives no list, and Enter picks instead of breaking the line (CC-22)', async () => {
    renderWithProviders(<Host initial="" context="doc" submit="mod-enter" />)
    setText('좋아요 :smi')
    fireEvent.keyUp(box(), { key: 'i' })
    expect(await screen.findByRole('option', { name: /😀/ })).toBeTruthy()
    expect(press({ key: 'Enter' })).toBe(false)
    expect(box().value).toMatch(/^좋아요 \p{Extended_Pictographic}/u)
    expect(box().value).not.toContain(':smi')
  })
})

describe('names in the writing box (M38)', () => {
  const HIDDEN = '0a1b2c3d-0000-4000-8000-00000000dead'
  /** A resolver that knows Alice and the Ticket, says the hidden one is not readable, and can be told answers later. */
  function resolver(known: Record<string, string>) {
    const listeners = new Set<() => void>()
    let version = 0
    const answers = new Map(Object.entries(known))
    const env: RichTextEnv = {
      workspaceId: 'w',
      space: undefined,
      navigate: vi.fn(),
      resolver: {
        subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
        getVersion: () => version,
        want: (kind, id) => (answers.has(id) ? { kind, id, available: true, title: answers.get(id)! } : id === HIDDEN ? { kind, id, available: false } : undefined),
      },
    }
    const answer = (id: string, title: string) => act(() => { answers.set(id, title); version += 1; listeners.forEach((listener) => listener()) })
    return { env, answer }
  }
  const stored = () => screen.getByTestId('stored').textContent
  const STORED = `hi [@](penfii:user/${ALICE}) and [#](penfii:ticket/${TICKET}) and [@](penfii:user/${HIDDEN}) end`

  it('shows names this reader may see; what it hands out (drafts, sending, Preview) keeps the neutral form', () => {
    const { env } = resolver({ [ALICE]: 'Alice [A]', [TICKET]: 'PFI-1 Fix' })
    const preview = vi.fn((text: string) => <p>{text}</p>)
    renderWithProviders(<RichTextEnvContext.Provider value={env}><Host initial={STORED} context="doc" submit="mod-enter" renderPreview={preview} /></RichTextEnvContext.Provider>)
    expect(box().value).toBe(`hi [@Alice \\[A\\]](penfii:user/${ALICE}) and [#PFI-1 Fix](penfii:ticket/${TICKET}) and [@](penfii:user/${HIDDEN}) end`)
    expect(stored()).toBe(STORED)
    type('!')
    expect(stored()).toBe(`${STORED}!`)
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }))
    expect(preview).toHaveBeenLastCalledWith(`${STORED}!`, 'document')
  })

  it('opens at the place asked for in the stored text', () => {
    const { env } = resolver({ [ALICE]: 'Alice Kim' })
    const onPreviewShown = vi.fn()
    const at = STORED.indexOf(' and [#')
    renderWithProviders(<RichTextEnvContext.Provider value={env}><Host initial={STORED} context="doc" submit="mod-enter" initialCaret={{ offset: at }} onPreviewShown={onPreviewShown} /></RichTextEnvContext.Provider>)
    expect(box().value.slice(box().selectionStart)).toMatch(/^ and \[#\]/)
  })

  it('puts in names that arrive late until the writer types, keeping the caret by the same words', async () => {
    const { env, answer } = resolver({})
    renderWithProviders(<RichTextEnvContext.Provider value={env}><Host initial={STORED} autoFocus /></RichTextEnvContext.Provider>)
    box().setSelectionRange(STORED.length - 3, STORED.length - 3)
    answer(ALICE, 'Alice')
    expect(box().value).toContain('[@Alice](penfii:user/')
    expect(box().value.slice(box().selectionStart)).toBe('end')
    type(' more')
    answer(TICKET, 'PFI-1 Fix')
    expect(box().value).toContain('[#](penfii:ticket/')
    expect(stored()).toBe(`${STORED} more`)
  })
})

describe('tables (CC-08)', () => {
  it('Tab goes to the next cell instead of leaving the field, and Enter at the end of the last row adds one', () => {
    renderWithProviders(<Host initial="" context="doc" submit="mod-enter" />)
    fireEvent.click(screen.getByRole('button', { name: 'Table' }))
    const el = box()
    const before = el.value
    expect(press({ key: 'Tab' })).toBe(false)
    expect(el.value).toBe(before)
    expect(el.selectionStart).toBeGreaterThan(0)
    // The last row written in, Enter at its end adds a row; on that empty row it ends the table.
    const end = el.value.lastIndexOf('|') + 1
    setText(`${el.value.slice(0, end - 2)}x |${el.value.slice(end)}`, end + 1)
    press({ key: 'Enter' })
    expect(el.value.slice(0, el.selectionStart).endsWith('x |\n| ')).toBe(true)
    const rowEnd = el.value.indexOf('\n', el.selectionStart) === -1 ? el.value.length : el.value.indexOf('\n', el.selectionStart)
    el.setSelectionRange(rowEnd, rowEnd)
    press({ key: 'Enter' })
    expect(el.value.slice(0, el.selectionStart).endsWith('x |\n\n')).toBe(true)
  })
})

describe('the heading button (CC-26)', () => {
  it('says which heading it makes and how to make the others', () => {
    renderWithProviders(<Host />)
    expect(screen.getByRole('button', { name: 'Heading' }).getAttribute('title')).toBe('Heading (H2) · other sizes: /h1, /h3')
  })
})

describe('a growing box and the text size of Settings (PFI-352)', () => {
  it('takes its new height when the size changes, without a key being pressed', async () => {
    let height = 100
    const scroll = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height)
    renderWithProviders(<Host initial="text" grow />)
    await waitFor(() => expect(box().style.height).toBe('100px'))
    height = 180
    act(() => saveDisplay({ ui: 'xlarge' }))
    expect(box().style.height).toBe('180px')
    act(() => saveDisplay(DISPLAY_DEFAULT))
    scroll.mockRestore()
  })
})
