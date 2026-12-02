import { afterEach, describe, expect, it, vi } from 'vitest'
import { focusEditorOnOpen } from './focusOnOpen'
import type { RichTextEditorHandle } from './RichTextEditor'

const frame = () => new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)))

/** An editor that is drawn (focus works) only after `draw()`. */
function lateEditor() {
  const target = document.createElement('div')
  target.tabIndex = 0
  document.body.append(target)
  let drawn = false
  const focus = vi.fn(() => {
    if (!drawn) return false
    target.focus()
    return true
  })
  return { ref: { current: { focus, insertText: vi.fn() } as RichTextEditorHandle }, target, focus, draw: () => { drawn = true } }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('focusEditorOnOpen', () => {
  it('focuses at once, without waiting a frame, when the editor is drawn', () => {
    const editor = lateEditor()
    editor.draw()
    focusEditorOnOpen(editor.ref)
    expect(document.activeElement).toBe(editor.target)
    expect(editor.focus).toHaveBeenCalledWith({ immediate: true })
  })

  it('focuses on the next frame when the editor draws late and nothing else took the focus', async () => {
    const editor = lateEditor()
    focusEditorOnOpen(editor.ref)
    editor.draw()
    await frame()
    expect(document.activeElement).toBe(editor.target)
  })

  it('leaves a field the person focused before the late editor was drawn', async () => {
    const editor = lateEditor()
    const title = document.createElement('input')
    document.body.append(title)
    focusEditorOnOpen(editor.ref)
    title.focus()
    editor.draw()
    await frame()
    expect(document.activeElement).toBe(title)
  })

  it('does nothing while `allowed` refuses, and nothing after the cleanup', async () => {
    const editor = lateEditor()
    editor.draw()
    focusEditorOnOpen(editor.ref, () => false)
    expect(editor.focus).not.toHaveBeenCalled()
    const late = lateEditor()
    const stop = focusEditorOnOpen(late.ref)
    stop()
    late.draw()
    await frame()
    expect(document.activeElement).not.toBe(late.target)
  })
})
