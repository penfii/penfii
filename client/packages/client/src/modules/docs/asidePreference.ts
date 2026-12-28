import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

/** Whether the info panel of a page is folded. A setting of this person in this browser: never sent anywhere, never part of a page. */
const PREFIX = 'penfii.doc.aside.v1'

export function asideKey(userId: string): string {
  return `${PREFIX}:${userId}`
}

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function readAsideCollapsed(userId: string): boolean {
  return storage()?.getItem(asideKey(userId)) === '1'
}

const listeners = new Set<() => void>()

export function useAsideCollapsed(userId: string): [boolean, (next: boolean) => void] {
  const collapsed = useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange)
      window.addEventListener('storage', onChange)
      return () => {
        listeners.delete(onChange)
        window.removeEventListener('storage', onChange)
      }
    },
    () => readAsideCollapsed(userId),
    () => false,
  )
  const set = useCallback(
    (next: boolean) => {
      try {
        if (next) storage()?.setItem(asideKey(userId), '1')
        else storage()?.removeItem(asideKey(userId))
      } catch {
        // A browser that refuses storage keeps the choice for this page view only (below).
      }
      listeners.forEach((listener) => listener())
    },
    [userId],
  )
  return [collapsed, set]
}

/** The width up to which the panel is not a column beside the text (`.doc-aside` in knowledge.css) but a sheet. */
export const ASIDE_SHEET_QUERY = '(max-width: 1100px)'

export function useAsideAsSheet(): boolean {
  const query = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(ASIDE_SHEET_QUERY).matches : false)
  const [sheet, setSheet] = useState(query)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const list = window.matchMedia(ASIDE_SHEET_QUERY)
    const onChange = () => setSheet(list.matches)
    onChange()
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [])
  return sheet
}

export type DocAsidePanel = ReturnType<typeof useDocAsidePanel>

/** The info panel as one thing: folded or not as a column beside the text, or open or not as a sheet in a narrow window. */
export function useDocAsidePanel(userId: string) {
  const [collapsed, setCollapsed] = useAsideCollapsed(userId)
  const asSheet = useAsideAsSheet()
  const [sheetOpen, setSheetOpen] = useState(false)
  return { collapsed, setCollapsed, asSheet, sheetOpen, setSheetOpen }
}
