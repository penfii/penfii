import type { MessagePlace } from '@penfii/contracts'

type Translate = (key: 'place.dm' | 'place.thread') => string

/** L23: where a message was written, as a list says it: "#channel", "DM", "#channel · Thread". */
export function placeLabel(place: MessagePlace | undefined, t: Translate): string | null {
  if (!place) return null
  const where = place.kind === 'DM' ? t('place.dm') : place.name ? `#${place.name}` : null
  if (!where) return null
  return place.thread ? `${where} · ${t('place.thread')}` : where
}
