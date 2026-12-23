import { useLayoutEffect, useRef, useState } from 'react'

const NEAR_BOTTOM = 80
/** How long a message found by a link or a jump stays marked (PFI-158). */
export const FLASH_MS = 1500

function distanceFromBottom(element: HTMLElement) {
  return element.scrollHeight - element.scrollTop - element.clientHeight
}

export function revealMessage(scroller: HTMLElement, id: string) {
  const node = scroller.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
  if (!(node instanceof HTMLElement)) return
  const view = scroller.getBoundingClientRect()
  const box = node.getBoundingClientRect()
  const pad = 12
  const fullyVisible = box.top >= view.top + pad && box.bottom <= view.bottom - pad
  if (!fullyVisible) {
    const top = box.top - view.top + scroller.scrollTop
    if (box.height >= scroller.clientHeight - pad * 2 || box.top < view.top + pad) {
      scroller.scrollTop = Math.max(0, top - pad)
    } else {
      scroller.scrollTop = Math.max(0, top - (scroller.clientHeight - box.height - pad))
    }
  }
  node.classList.add('flash')
  window.setTimeout(() => node.classList.remove('flash'), FLASH_MS)
}

/** Brings an opened message to the middle of the list (or its top, when it is taller than the list). */
export function centerMessage(scroller: HTMLElement, id: string): boolean {
  const node = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')].find((item) => item.dataset.messageId === id)
  if (!node) return false
  const view = scroller.getBoundingClientRect()
  const box = node.getBoundingClientRect()
  const top = box.top - view.top + scroller.scrollTop
  const room = scroller.clientHeight - box.height
  scroller.scrollTop = Math.max(0, room > 24 ? top - room / 2 : top - 12)
  return true
}

/** The keyboard focus on a message's row, where it is, without scrolling (a message a link opened). */
export function focusRow(scroller: HTMLElement, id: string) {
  const node = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')].find((item) => item.dataset.messageId === id)
  if (node && node.tabIndex >= -1) node.focus({ preventScroll: true })
}

/** Puts a message near the top of the list, the line above it in view (M49: the first unread message). */
export function startAtMessage(scroller: HTMLElement, id: string): boolean {
  const node = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')].find((item) => item.dataset.messageId === id)
  if (!node) return false
  const view = scroller.getBoundingClientRect()
  const box = node.getBoundingClientRect()
  // The unread line stands above its message: it must come to rest below whatever floats over the top of the list (the scroll padding).
  const line = node.previousElementSibling?.classList.contains('unread-line') ? node.previousElementSibling : null
  const above = line ? box.top - line.getBoundingClientRect().top + (parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0) : 0
  scroller.scrollTop = Math.max(0, box.top - view.top + scroller.scrollTop - Math.max(48, above))
  return true
}

/** Keeps a message list on the latest row only while the reader is already there. */
export function useFollowScroll(scroller: HTMLElement | null, version: number, resetKey: string) {
  const atBottom = useRef(true)
  const stick = useRef(true)
  const seen = useRef(0)
  const hold = useRef<{ height: number; top: number; append: boolean } | null>(null)
  const reset = useRef(resetKey)
  const [pending, setPending] = useState(0)

  // The list geometry the ResizeObserver last looked at (see below).
  const knownSize = useRef({ width: 0, height: 0, contentHeight: 0 })

  useLayoutEffect(() => {
    if (!scroller) return
    knownSize.current = { width: scroller.clientWidth, height: scroller.clientHeight, contentHeight: scroller.scrollHeight }
    const onScroll = () => {
      // A size change can wrap the messages or change the room left by the composer. The browser may adjust the
      // scroll position before the ResizeObserver runs; that is not the reader leaving the bottom. The observer
      // (which runs after this event) decides whether to re-anchor.
      if (
        scroller.clientWidth !== knownSize.current.width ||
        scroller.clientHeight !== knownSize.current.height ||
        scroller.scrollHeight !== knownSize.current.contentHeight
      ) return
      const near = distanceFromBottom(scroller) <= NEAR_BOTTOM
      atBottom.current = near
      if (near) setPending(0)
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [scroller])

  // A width change re-wraps the lines; a height change can come from the composer taking more room; and a message can
  // grow after it has rendered (for example when its font finishes loading). Keep a reader who was at the bottom there.
  useLayoutEffect(() => {
    if (!scroller || typeof ResizeObserver === 'undefined') return
    const watcher = new ResizeObserver(() => {
      const width = scroller.clientWidth
      const height = scroller.clientHeight
      const contentHeight = scroller.scrollHeight
      if (width === knownSize.current.width && height === knownSize.current.height && contentHeight === knownSize.current.contentHeight) return
      knownSize.current = { width, height, contentHeight }
      if (atBottom.current) scroller.scrollTop = scroller.scrollHeight
    })
    watcher.observe(scroller)
    for (const child of scroller.children) watcher.observe(child)
    return () => watcher.disconnect()
  }, [scroller, version])

  useLayoutEffect(() => {
    if (!scroller) return
    if (reset.current !== resetKey) {
      reset.current = resetKey
      seen.current = version
      stick.current = false
      atBottom.current = true
      scroller.scrollTop = scroller.scrollHeight
      setPending(0)
      return
    }
    const delta = version - seen.current
    seen.current = version
    if (hold.current) {
      const added = scroller.scrollHeight - hold.current.height
      // Rows added above keep what is on screen in place; rows added below need nothing.
      scroller.scrollTop = hold.current.append ? hold.current.top : hold.current.top + Math.max(0, added)
      hold.current = null
      return
    }
    if (stick.current || (delta > 0 && atBottom.current)) {
      scroller.scrollTop = scroller.scrollHeight
      stick.current = false
      atBottom.current = true
      setPending(0)
      return
    }
    if (delta <= 0) return
    setPending((count) => count + delta)
  }, [resetKey, scroller, version])

  return {
    pending,
    pin() {
      stick.current = true
    },
    holdScroll() {
      if (!scroller) return
      hold.current = { height: scroller.scrollHeight, top: scroller.scrollTop, append: false }
    },
    /**
     * Like holdScroll, for rows about to be added below (a newer page of an opened message's surroundings). The reader is at the
     * end of what is loaded, not at the latest message, so the page must not pull them to its end: otherwise each page that
     * arrives while they scroll down is skipped whole, and the next one is asked for at once.
     */
    holdPosition() {
      if (!scroller) return
      hold.current = { height: scroller.scrollHeight, top: scroller.scrollTop, append: true }
      atBottom.current = false
    },
    /** After the list was moved to an opened message: follow the latest only if that left it at the bottom. */
    settle() {
      if (!scroller) return
      atBottom.current = distanceFromBottom(scroller) <= NEAR_BOTTOM
      stick.current = false
    },
    releaseHold() {
      hold.current = null
      if (scroller) atBottom.current = distanceFromBottom(scroller) <= NEAR_BOTTOM
    },
    jump() {
      if (!scroller) return
      scroller.scrollTop = scroller.scrollHeight
      atBottom.current = true
      stick.current = false
      setPending(0)
    },
  }
}

/**
 * Keeps the reader on the message they were reading when the rows change height as a whole (the chat density, PFI-162):
 * the row at the top of the list stays where it was, or the list stays at its end when it was there. `key` is what changes.
 * The place is read while the old rows are still on screen (while rendering, which only reads), and put back after the new ones are.
 */
export function useKeepPlace(scroller: HTMLElement | null, key: string) {
  const seen = useRef(key)
  const place = useRef<{ id: string; offset: number } | 'end' | null>(null)
  if (seen.current !== key) {
    seen.current = key
    place.current = scroller ? readPlace(scroller) : null
  }
  useLayoutEffect(() => {
    const held = place.current
    place.current = null
    if (!held || !scroller) return
    if (held === 'end') {
      scroller.scrollTop = scroller.scrollHeight
      return
    }
    const node = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')].find((item) => item.dataset.messageId === held.id)
    if (!node) return
    scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - held.offset
  }, [key, scroller])
}

function readPlace(scroller: HTMLElement): { id: string; offset: number } | 'end' | null {
  if (distanceFromBottom(scroller) <= NEAR_BOTTOM) return 'end'
  const view = scroller.getBoundingClientRect()
  for (const node of scroller.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const box = node.getBoundingClientRect()
    if (box.bottom > view.top + 1 && node.dataset.messageId) return { id: node.dataset.messageId, offset: box.top - view.top }
  }
  return null
}
