import { diffReplace, type EditState } from './format'

/**
 * Puts `next` into the textarea as ONE replacement of the smallest range that changed, through `insertText`, so the browser
 * records a single undo step (Ctrl+Z reverts the whole format, Ctrl+Y brings it back) and the textarea fires its own
 * `input` event. Where the browser has no `execCommand` (a test DOM) the value is set and `input` is fired by hand.
 * Assigning `textarea.value` directly would clear the undo history in the browsers, so that is only the fallback.
 */
export function applyState(textarea: HTMLTextAreaElement, next: EditState): void {
  const { from, to, text } = diffReplace(textarea.value, next.value)
  textarea.focus({ preventScroll: true })
  textarea.setSelectionRange(from, to)
  let done = false
  const exec = (document as Document & { execCommand?: (command: string, ui?: boolean, value?: string) => boolean }).execCommand
  if (typeof exec === 'function') {
    try {
      done = text === '' && from !== to ? exec.call(document, 'delete') : exec.call(document, 'insertText', false, text)
    } catch {
      done = false
    }
  }
  if (!done || textarea.value !== next.value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    if (setter) setter.call(textarea, next.value)
    else textarea.value = next.value
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  }
  textarea.setSelectionRange(next.start, next.end, next.direction)
}
