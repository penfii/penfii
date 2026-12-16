import type { FormatCommand } from './format'

/** The editor's chords; `Mod` is Ctrl, or ⌘ on a Mac. */
export const SHORTCUTS: ReadonlyArray<{ chord: string; command: FormatCommand }> = [
  { chord: 'Mod-b', command: { kind: 'bold' } },
  { chord: 'Mod-i', command: { kind: 'italic' } },
  { chord: 'Mod-Shift-s', command: { kind: 'strike' } },
  { chord: 'Mod-e', command: { kind: 'code' } },
  { chord: 'Mod-k', command: { kind: 'link' } },
  { chord: 'Mod-Shift-b', command: { kind: 'quote' } },
  { chord: 'Mod-Shift-8', command: { kind: 'bullet' } },
  { chord: 'Mod-Shift-7', command: { kind: 'ordered' } },
  { chord: 'Mod-Alt-c', command: { kind: 'codeBlock' } },
]

export function chordOf(command: FormatCommand): string | undefined {
  return SHORTCUTS.find((entry) => entry.command.kind === command.kind)?.chord
}

export function matchShortcut(event: { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }): FormatCommand | null {
  if (!(event.ctrlKey || event.metaKey)) return null
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key
  for (const { chord, command } of SHORTCUTS) {
    const parts = chord.split('-')
    const want = parts.at(-1)!.toLowerCase()
    const digit = /^\d$/.test(want) && event.code === `Digit${want}`
    if (!(key === want || digit || (event.code !== undefined && event.code === `Key${want.toUpperCase()}`))) continue
    if (parts.includes('Shift') !== event.shiftKey || parts.includes('Alt') !== event.altKey) continue
    return command
  }
  return null
}

export function shortcutText(chord: string, mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)): string {
  const parts = chord.split('-')
  const key = parts.at(-1)!
  const mods = [parts.includes('Mod') ? (mac ? 'Cmd' : 'Ctrl') : '', parts.includes('Shift') ? 'Shift' : '', parts.includes('Alt') ? (mac ? 'Option' : 'Alt') : ''].filter(Boolean)
  return [...mods, key.length === 1 ? key.toUpperCase() : key].join('+')
}
