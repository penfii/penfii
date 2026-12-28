import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

/** The "more" menu and the reaction picker of a row's bar. Held by the row: they outlive the bar while an edit is open. */
export function useActionMenu() {
  const [more, setMore] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  // The menu hangs below the message; at the end of the list it is brought into view instead of left under the composer.
  useEffect(() => {
    if (!more) return
    menuRef.current?.scrollIntoView({ block: 'nearest' })
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
  }, [more])
  /** Arrow keys move between the items; Escape closes the menu and returns to its button. */
  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation()
      setMore(false)
      toggleRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    const at = items.indexOf(document.activeElement as HTMLElement)
    items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
    event.preventDefault()
  }
  const [pickerOpen, setPickerOpen] = useState(false)
  const reactRef = useRef<HTMLButtonElement>(null)
  /** The picker goes with what was focused in it: by keyboard, the focus returns to the button that opened it. */
  const closePicker = (toButton: boolean) => {
    if (toButton) reactRef.current?.focus()
    setPickerOpen(false)
  }
  /** The pointer left the row. */
  const close = () => { setMore(false); setPickerOpen(false) }
  return { more, setMore, menuRef, toggleRef, onMenuKey, pickerOpen, setPickerOpen, reactRef, closePicker, close }
}
