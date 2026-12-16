import { useEffect, useRef, useState, type ChangeEvent, type CompositionEvent } from 'react'

/** How long typing rests before the text goes to the address: one entry per pause, not one per key. */
const SETTLE_MS = 250

/**
 * A text box whose text is also kept in the address (a filter, a search). The box owns its text: what the person types
 * shows at once and goes to the address when typing rests (`commit`, which should replace the history entry). The address
 * sets the box only when it changes to a text this box did not send: Back, Forward, a link, Clear filters.
 *
 * Reading the box straight from the address loses letters: in Firefox and WebKit a render with the address of an earlier
 * key can come after the next key, and puts the older text back (X2-02). A write during a Korean composition would cut
 * the syllable, so none is made until the composition ends.
 */
export function useUrlText(fromUrl: string, commit: (text: string) => void) {
  const [text, setText] = useState(fromUrl)
  /** Texts sent to the address that have not come back yet, oldest first. */
  const sent = useRef<string[]>([])
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const composing = useRef(false)
  const address = useRef(fromUrl)
  const write = useRef(commit)
  useEffect(() => {
    write.current = commit
  })

  useEffect(() => {
    address.current = fromUrl
    // The address may keep the text without the spaces around it: "login " comes back as "login" and is still our own.
    const at = sent.current.findIndex((value) => value === fromUrl || value.trim() === fromUrl)
    if (at >= 0) {
      // Our own write coming back (with any earlier ones it overtook): the box already shows newer text.
      sent.current.splice(0, at + 1)
      return
    }
    // A text this box never sent (the effect runs only when the address changes): Back, a link, Clear. It wins, and a
    // write still waiting is dropped, since it would undo it.
    clearTimeout(timer.current)
    timer.current = undefined
    sent.current = []
    setText(fromUrl)
  }, [fromUrl])

  useEffect(() => () => clearTimeout(timer.current), [])

  function send(value: string) {
    clearTimeout(timer.current)
    timer.current = undefined
    if (value === address.current && sent.current.length === 0) return
    sent.current.push(value)
    write.current(value)
  }

  function later(value: string) {
    clearTimeout(timer.current)
    timer.current = setTimeout(() => send(value), SETTLE_MS)
  }

  return {
    value: text,
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      setText(event.target.value)
      if (!composing.current) later(event.target.value)
    },
    onCompositionStart: () => {
      composing.current = true
      clearTimeout(timer.current)
    },
    onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
      composing.current = false
      later(event.currentTarget.value)
    },
    onBlur: () => {
      if (timer.current !== undefined) send(text)
    },
  }
}
