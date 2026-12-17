/** The window event the "Quick jump" buttons send; the palette opens on it (the keyboard chord is the other way in). */
export const OPEN_PALETTE_EVENT = 'penfii:open-palette'

/**
 * Whether a key press is the chord that opens or closes Quick jump (Ctrl/⌘+K). A field that uses Ctrl+K itself (the Markdown
 * editor's link) took it: the palette stays shut. Ctrl+Alt+K opens it from there, as on GitHub (CC-01).
 */
export function isPaletteChord(event: KeyboardEvent): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return false
  return !event.defaultPrevented || event.altKey
}
