import { cleanup, fireEvent } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCALE_STORAGE_KEY } from '../../i18n/messages'
import { renderWithProviders } from '../../test/renderWithProviders'
import { RichTextEnvContext, type RichTextEnv } from '../../markdown/env'
import { MarkdownEditor } from './MarkdownEditor'
import type { MarkdownEditorProps } from './types'

const ID = '0a1b2c3d-0000-4000-8000-00000000a11c'

function Host({ initial = '', onStored, ...rest }: Partial<MarkdownEditorProps> & { initial?: string; onStored?: (value: string) => void }) {
  const [value, setValue] = useState(initial)
  return <MarkdownEditor value={value} onChange={(next) => { onStored?.(next); setValue(next) }} context="chat" submit="enter" label="Message" toolbar="full" renderPreview={() => null} {...rest} />
}
const box = () => document.querySelector<HTMLTextAreaElement>('textarea.md-textarea')!

/** What a browser sends before it inserts a typed character; true when nothing cancelled it. */
function typeOver(from: number, to: number, data: string, init: InputEventInit = {}): boolean {
  const el = box()
  el.focus()
  el.setSelectionRange(from, to)
  return fireEvent(el, new InputEvent('beforeinput', { inputType: 'insertText', data, bubbles: true, cancelable: true, ...init }))
}

beforeEach(() => localStorage.setItem(LOCALE_STORAGE_KEY, 'en-US'))
afterEach(() => {
  localStorage.removeItem(LOCALE_STORAGE_KEY)
  cleanup()
  vi.restoreAllMocks()
  delete (document as { execCommand?: unknown }).execCommand
})

describe('Typing a delimiter over a selection (PFI-179)', () => {
  it.each([
    ['(', 'hello (world)'],
    ['[', 'hello [world]'],
    ['{', 'hello {world}'],
    ['"', 'hello "world"'],
    ["'", "hello 'world'"],
    ['`', 'hello `world`'],
  ])('%s wraps the words, keeps them selected and stores the wrapped text', (typed, wrapped) => {
    const stored = vi.fn()
    renderWithProviders(<Host initial="hello world" onStored={stored} />)
    expect(typeOver(6, 11, typed)).toBe(false)
    expect(box().value).toBe(wrapped)
    expect(stored).toHaveBeenLastCalledWith(wrapped)
    expect(box().value.slice(box().selectionStart, box().selectionEnd)).toBe('world')
  })

  it('keeps the direction of the selection and wraps again on a second press', () => {
    renderWithProviders(<Host initial="hello world" />)
    box().focus()
    box().setSelectionRange(6, 11, 'backward')
    fireEvent(box(), new InputEvent('beforeinput', { inputType: 'insertText', data: '"', bubbles: true, cancelable: true }))
    expect(box().value).toBe('hello "world"')
    expect(box().selectionDirection).toBe('backward')
    fireEvent(box(), new InputEvent('beforeinput', { inputType: 'insertText', data: '"', bubbles: true, cancelable: true }))
    expect(box().value).toBe('hello ""world""')
    expect(box().value.slice(box().selectionStart, box().selectionEnd)).toBe('world')
  })

  it('is one edit for the browser: a single insertText, so one undo brings the old text back', () => {
    const calls: Array<{ command: string; text?: string }> = []
    ;(document as { execCommand?: unknown }).execCommand = (command: string, _ui?: boolean, text?: string) => {
      calls.push({ command, text })
      const el = box()
      el.setRangeText(text ?? '', el.selectionStart, el.selectionEnd, 'end')
      fireEvent.input(el)
      return true
    }
    renderWithProviders(<Host initial="hello world" />)
    typeOver(6, 11, '(')
    expect(calls).toEqual([{ command: 'insertText', text: '(world)' }])
    expect(box().value).toBe('hello (world)')
  })

  it('wraps several lines in a fenced block and one line in a code span with a longer delimiter', () => {
    renderWithProviders(<Host initial={'one\ntwo'} />)
    typeOver(0, 7, '`')
    expect(box().value).toBe('```\none\ntwo\n```')
    cleanup()
    renderWithProviders(<Host initial="a`b" />)
    typeOver(0, 3, '`')
    expect(box().value).toBe('``a`b``')
  })

  it('does nothing special for no selection, a paste, a drop, an input method or a disabled box', () => {
    renderWithProviders(<Host initial="hello world" />)
    expect(typeOver(6, 6, '(')).toBe(true)
    expect(box().value).toBe('hello world')
    expect(typeOver(6, 11, '(', { inputType: 'insertFromPaste' })).toBe(true)
    expect(typeOver(6, 11, '(', { inputType: 'insertFromDrop' })).toBe(true)
    expect(typeOver(6, 11, '(', { inputType: 'insertCompositionText', isComposing: true })).toBe(true)
    expect(typeOver(6, 11, '(', { isComposing: true })).toBe(true)
    expect(typeOver(6, 11, 'x')).toBe(true)
    expect(typeOver(6, 11, '((')).toBe(true)
    expect(box().value).toBe('hello world')
    cleanup()
    renderWithProviders(<Host initial="hello world" disabled />)
    expect(typeOver(6, 11, '(')).toBe(true)
  })

  it('does not wrap while an input method is composing, even for a plain insertText', () => {
    renderWithProviders(<Host initial="한글 text" />)
    fireEvent.compositionStart(box())
    expect(typeOver(0, 2, '(')).toBe(true)
    expect(box().value).toBe('한글 text')
    fireEvent.compositionEnd(box())
    expect(typeOver(0, 2, '(')).toBe(false)
    expect(box().value).toBe('(한글) text')
  })

  it('never splits or wraps a reference it should keep whole, and stores the neutral form', () => {
    const stored = vi.fn()
    const link = `[@](penfii:user/${ID})`
    renderWithProviders(<Host initial={`ask ${link} now`} onStored={stored} />)
    // Inside the token: swallowed, nothing changes.
    expect(typeOver(7, 20, '"')).toBe(false)
    expect(typeOver(0, 8, '`')).toBe(false)
    expect(box().value).toBe(`ask ${link} now`)
    expect(stored).not.toHaveBeenCalled()
    // A whole token in a bracket, canonical value intact; in code, never.
    expect(typeOver(4, 4 + link.length, '(')).toBe(false)
    expect(box().value).toBe(`ask (${link}) now`)
    expect(stored).toHaveBeenLastCalledWith(`ask (${link}) now`)
    expect(typeOver(0, box().value.length, '`')).toBe(false)
    expect(box().value).toBe(`ask (${link}) now`)
  })

  it('wraps a named reference whole and stores the neutral value, never the name', () => {
    const stored = vi.fn()
    const env: RichTextEnv = {
      workspaceId: 'w',
      space: undefined,
      navigate: vi.fn(),
      resolver: { subscribe: () => () => undefined, getVersion: () => 0, want: (kind, id) => ({ kind, id, available: true, title: 'Ada Lovelace' }) },
    }
    renderWithProviders(<RichTextEnvContext.Provider value={env}><Host initial={`ask [@](penfii:user/${ID}) now`} onStored={stored} /></RichTextEnvContext.Provider>)
    const shown = `[@Ada Lovelace](penfii:user/${ID})`
    expect(box().value).toBe(`ask ${shown} now`)
    // A boundary inside the shown label or address is inside the token.
    expect(typeOver(8, 15, '"')).toBe(false)
    expect(box().value).toBe(`ask ${shown} now`)
    expect(typeOver(4, 4 + shown.length, '"')).toBe(false)
    expect(box().value).toBe(`ask "${shown}" now`)
    expect(stored).toHaveBeenLastCalledWith(`ask "[@](penfii:user/${ID})" now`)
    expect(stored.mock.calls.every(([value]) => !String(value).includes('Ada'))).toBe(true)
    expect(typeOver(4, 5 + shown.length, '`')).toBe(false)
    expect(box().value).toBe(`ask "${shown}" now`)
  })
})
