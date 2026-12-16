import { useLayoutEffect, useRef, useState } from 'react'

/**
 * The page and the Detail Panel are rendered once, by `ResponsiveShell`, into elements it owns. The desktop and the
 * phone frame only say where those elements go (`HostSlot`). A resize across the phone width swaps the frame and moves
 * the elements; the React tree inside them is the same one, so what was typed in a form or an editor is still there.
 */
export type ShellSlots = { page: HTMLElement; detail: HTMLElement }

/** An element that lives for as long as the shell does and is moved between frames. */
export function useSlotElements(): ShellSlots {
  const [slots] = useState<ShellSlots>(() => {
    // The page's main landmark (a real <main>, so a <header> inside it is not a banner), and what the skip link's address names.
    // The phone frame hosts it without a <main> of its own around it.
    const page = document.createElement('main')
    page.id = 'main'
    page.className = 'product-main'
    // Its children take part in the frame's layout as if the element were not there.
    const detail = document.createElement('div')
    detail.style.display = 'contents'
    return { page, detail }
  })
  return slots
}

/**
 * What a move of a host would lose: the focused element inside it with its caret and selection, and every scroll
 * position inside it. Removing an element from the document blurs what is focused in it (Firefox says nothing about
 * it) and drops scroll positions; rotating a tablet or docking a window must not take the caret away (S3).
 */
type HostState = {
  focused: HTMLElement | null
  text: { start: number; end: number; direction: 'forward' | 'backward' | 'none' } | null
  ranges: Range[]
  scrolled: Array<{ element: Element; top: number; left: number }>
}

function isTextField(element: Element): element is HTMLInputElement | HTMLTextAreaElement {
  return element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && element.selectionStart !== null)
}

function captureHost(host: HTMLElement): HostState {
  const active = document.activeElement
  const focused = active instanceof HTMLElement && active !== host && host.contains(active) ? active : null
  let text: HostState['text'] = null
  if (focused && isTextField(focused)) {
    text = { start: focused.selectionStart ?? 0, end: focused.selectionEnd ?? 0, direction: focused.selectionDirection ?? 'none' }
  }
  const ranges: Range[] = []
  const selection = document.getSelection()
  if (focused && !text && selection) {
    for (let index = 0; index < selection.rangeCount; index += 1) {
      const range = selection.getRangeAt(index)
      if (host.contains(range.commonAncestorContainer)) ranges.push(range.cloneRange())
    }
  }
  const scrolled: HostState['scrolled'] = []
  const record = (element: Element) => {
    if (element.scrollTop !== 0 || element.scrollLeft !== 0) scrolled.push({ element, top: element.scrollTop, left: element.scrollLeft })
  }
  record(host)
  for (const element of host.querySelectorAll('*')) record(element)
  return { focused, text, ranges, scrolled }
}

function restoreHost(host: HTMLElement, state: HostState): void {
  for (const { element, top, left } of state.scrolled) {
    if (!host.contains(element)) continue
    element.scrollTop = top
    element.scrollLeft = left
  }
  const { focused } = state
  if (!focused || !host.contains(focused)) return
  if (document.activeElement !== focused) focused.focus({ preventScroll: true })
  if (state.text && isTextField(focused)) {
    const { start, end, direction } = state.text
    if (focused.selectionStart !== start || focused.selectionEnd !== end) focused.setSelectionRange(start, end, direction)
  } else if (state.ranges.length > 0) {
    const selection = document.getSelection()
    const ranges = state.ranges.filter((range) => host.contains(range.commonAncestorContainer))
    if (selection && ranges.length > 0) {
      selection.removeAllRanges()
      for (const range of ranges) selection.addRange(range)
    }
  }
}

/** Where a host waits, still in the document, while one frame is swapped for the next in the same commit. */
let parking: HTMLElement | null = null
function parkingSpot(): HTMLElement {
  if (!parking || !parking.isConnected) {
    parking = document.createElement('div')
    parking.hidden = true
    parking.setAttribute('data-host-parking', '')
    document.body.append(parking)
  }
  return parking
}

/** `moveBefore` moves an element without taking it out of the document: Chromium keeps its focus and an IME composition. */
type MovingParent = ParentNode & { moveBefore?: (node: Node, child: Node | null) => void }
function move(host: HTMLElement, parent: MovingParent, before: Node | null): void {
  if (typeof parent.moveBefore === 'function' && host.isConnected && (parent as Node).isConnected) parent.moveBefore(host, before)
  else parent.insertBefore(host, before)
}

const parked = new WeakMap<HTMLElement, HostState>()

/**
 * Puts `host` into the frame, right after this (invisible) marker. React owns the marker; the host is moved by hand, and
 * is taken out again before the frame is removed so that it survives into the next frame. Focus, caret, selection and
 * scroll positions inside it are carried across: the next frame's slot takes the host in the same commit.
 */
export function HostSlot({ host }: { host: HTMLElement }) {
  const marker = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    const at = marker.current
    const parent = at?.parentNode
    if (!at || !parent) return
    const state = parked.get(host) ?? (host.isConnected ? captureHost(host) : null)
    parked.delete(host)
    move(host, parent, at.nextSibling)
    if (state) restoreHost(host, state)
    return () => {
      if (!host.isConnected) return
      parked.set(host, captureHost(host))
      move(host, parkingSpot(), null)
      // No frame took it in this commit (the shell is going away): it leaves the document.
      queueMicrotask(() => {
        if (host.parentNode !== parking) return
        parked.delete(host)
        host.remove()
      })
    }
  }, [host])
  return <span ref={marker} hidden data-host-slot="" />
}
