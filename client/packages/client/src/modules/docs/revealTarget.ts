import { useEffect } from 'react'

/** How long the reveal waits for the element to be drawn (the editor loads on its own). */
const WAIT_MS = 5000
/** How long the element stays marked once it was found. */
const MARK_MS = 2400

/** The id of the body block that shows `fileId`, at any depth. `null` when the body no longer has it. */
export function blockOfFile(blocks: unknown[], fileId: string): string | null {
  const url = `/v1/files/${fileId}/content`
  for (const block of blocks) {
    if (typeof block !== 'object' || block === null) continue
    const { id, props, children } = block as { id?: unknown; props?: { url?: unknown }; children?: unknown }
    if (props?.url === url && typeof id === 'string') return id
    if (Array.isArray(children)) {
      const inner = blockOfFile(children, fileId)
      if (inner) return inner
    }
  }
  return null
}

/** A value for a CSS attribute selector written in double quotes. */
export function quoted(value: string): string {
  return value.replace(/["\\]/g, (char) => `\\${char}`)
}

/**
 * Brings what a link pointed at into view once it is drawn and marks it for a moment. A target that
 * never appears (taken out of the page, a deleted comment) leaves the page as it opened. The mark is a
 * style rule for the selector, not an attribute on the element: the editor redraws the blocks it owns
 * and would drop anything written onto them.
 */
export function useRevealTarget(selector: string | null) {
  useEffect(() => {
    if (!selector) return
    const started = Date.now()
    let frame = 0
    let timer: number | undefined
    let mark = null as HTMLStyleElement | null
    const look = () => {
      const element = document.querySelector<HTMLElement>(selector)
      if (element) {
        element.scrollIntoView?.({ block: 'center' })
        mark = document.createElement('style')
        mark.setAttribute('data-reveal', '')
        mark.textContent = `${selector} { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 6px; }`
        document.head.appendChild(mark)
        timer = window.setTimeout(() => mark?.remove(), MARK_MS)
        return
      }
      if (Date.now() - started < WAIT_MS) frame = window.requestAnimationFrame(look)
    }
    frame = window.requestAnimationFrame(look)
    return () => {
      window.cancelAnimationFrame(frame)
      if (timer !== undefined) window.clearTimeout(timer)
      mark?.remove()
    }
  }, [selector])
}
