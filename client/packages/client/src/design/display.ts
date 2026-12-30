import { useSyncExternalStore } from 'react'

/**
 * The three personal display settings (PFI-352): interface text size, content text size and density. Kept per browser like the
 * theme (device keys, so they stay through a sign-out) and applied to `<html>`: the interface size is its font size, which every
 * rem follows; `--content-k` scales what is read and written; `--row-d` is added above and below a row.
 *
 * What was chosen is held in memory and storage is read only at the start and on another tab's notice, so a storage that
 * cannot be read or written still applies the choice for this page.
 */
export const UI_SIZES = ['small', 'default', 'large', 'xlarge'] as const
export const CONTENT_SIZES = ['match', 'small', 'default', 'large', 'xlarge'] as const
export const DENSITIES = ['compact', 'default', 'comfortable'] as const

export type Display = {
  ui: (typeof UI_SIZES)[number]
  content: (typeof CONTENT_SIZES)[number]
  density: (typeof DENSITIES)[number]
}

export const DISPLAY_DEFAULT: Display = { ui: 'default', content: 'match', density: 'default' }
export const DISPLAY_KEYS: Record<keyof Display, string> = {
  ui: 'penfii.display.ui',
  content: 'penfii.display.content',
  density: 'penfii.display.density',
}
const VALUES: Record<keyof Display, readonly string[]> = { ui: UI_SIZES, content: CONTENT_SIZES, density: DENSITIES }
const FIELDS = Object.keys(DISPLAY_KEYS) as (keyof Display)[]

/** The text of each size in px at the browser's default 16px; "Default" is the product's 14px. */
const PX = { small: 13, default: 14, large: 16, xlarge: 18 } as const
const ROW_DELTA = { compact: -2, default: 0, comfortable: 3 } as const

let current: Display = DISPLAY_DEFAULT
const listeners = new Set<() => void>()
const CHANGED = 'penfii:display-changed'

function known<K extends keyof Display>(field: K, value: string | null): Display[K] {
  return (VALUES[field].includes(value ?? '') ? value : DISPLAY_DEFAULT[field]) as Display[K]
}

function set(element: HTMLElement, name: string, value: string): void {
  if (value) element.style.setProperty(name, value)
  else element.style.removeProperty(name)
}

/** Puts the settings on `<html>`. A default sets nothing, so the page is exactly as without them. */
function apply(display: Display): void {
  const root = document.documentElement
  // For the layouts that change with larger text only (PFI-353).
  if (display.ui === 'large' || display.ui === 'xlarge') root.dataset.uiSize = display.ui
  else delete root.dataset.uiSize
  set(root, 'font-size', display.ui === 'default' ? '' : `${((PX[display.ui] / PX.default) * 100).toFixed(3)}%`)
  set(root, '--content-k', display.content === 'match' ? '' : String(PX[display.content] / PX[display.ui]))
  set(root, '--row-d', display.density === 'default' ? '' : `${String(ROW_DELTA[display.density])}px`)
}

function adopt(next: Display): void {
  if (FIELDS.every((field) => next[field] === current[field])) return
  current = next
  apply(next)
  listeners.forEach((listener) => listener())
  // For what measures text in pixels: charts, growing editors.
  window.dispatchEvent(new Event(CHANGED))
}

export function readDisplay(): Display {
  return current
}

export function saveDisplay(change: Partial<Display>): void {
  const next = { ...current, ...change }
  for (const field of FIELDS) {
    if (next[field] === current[field]) continue
    try {
      if (next[field] === DISPLAY_DEFAULT[field]) window.localStorage.removeItem(DISPLAY_KEYS[field])
      else window.localStorage.setItem(DISPLAY_KEYS[field], next[field])
    } catch {
      // No storage: the choice holds for this page.
    }
  }
  adopt(next)
}

/** Reads what this browser keeps, applies it, and follows the other tabs. Called once, before the first screen is drawn. */
export function startDisplay(): () => void {
  const stored = { ...DISPLAY_DEFAULT }
  for (const field of FIELDS) {
    try {
      Object.assign(stored, { [field]: known(field, window.localStorage.getItem(DISPLAY_KEYS[field])) })
    } catch {
      // A blocked storage keeps the default.
    }
  }
  current = stored
  apply(stored)
  const fromOtherTab = (event: StorageEvent) => {
    // `key` is null when the other tab cleared the whole storage.
    if (event.key === null) return adopt(DISPLAY_DEFAULT)
    const field = FIELDS.find((name) => DISPLAY_KEYS[name] === event.key)
    if (field) adopt({ ...current, [field]: known(field, event.newValue) })
  }
  window.addEventListener('storage', fromOtherTab)
  return () => window.removeEventListener('storage', fromOtherTab)
}

/** Calls `fn` after a setting changed and the page has its new sizes. */
export function onDisplayChanged(fn: () => void): () => void {
  window.addEventListener(CHANGED, fn)
  return () => window.removeEventListener(CHANGED, fn)
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useDisplay(): Display {
  return useSyncExternalStore(subscribe, readDisplay, () => DISPLAY_DEFAULT)
}
