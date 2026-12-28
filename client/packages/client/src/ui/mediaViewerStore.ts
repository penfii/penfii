/**
 * What the app's media viewer shows. Kept apart from the viewer itself so that a text (markdown/) can ask for a file
 * without depending on the files feature; `modules/files/mediaViewer` draws it.
 */

/** One thing the viewer can show. Images and videos can be paged through; a table or a PDF opens alone. */
export type ViewerItem = {
  kind: 'image' | 'video' | 'csv' | 'pdf'
  src: string
  name: string
}

export type OpenViewer = { items: ViewerItem[]; index: number }

let current: OpenViewer | null = null
const listeners = new Set<(open: OpenViewer | null) => void>()

export function publishViewer(open: OpenViewer | null): void {
  current = open
  for (const listener of listeners) listener(open)
}

export function viewerNow(): OpenViewer | null {
  return current
}

export function watchViewer(listener: (open: OpenViewer | null) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function openMediaViewer(items: ViewerItem[], index = 0): void {
  if (items.length > 0) publishViewer({ items, index: Math.min(Math.max(index, 0), items.length - 1) })
}

export function closeMediaViewer(): void {
  publishViewer(null)
}
