/**
 * Pages this tab moved itself, so an open page can tell its own move from someone else's (PFI-085 #7). Only pages
 * whose place (project, parent) the move changes are noted, sub-pages included when the project changes; a note the
 * answer shows to be wrong (the page kept its place) is forgotten. Each note is taken once, by the open page that sees
 * the change: a note left over would hide a later move by someone else.
 */
const moved = new Set<string>()

export function noteOwnMove(ids: Iterable<string>): void {
  for (const id of ids) moved.add(id)
}

/** True (and forgotten) when this tab moved the page; false when the change came from elsewhere. */
export function takeOwnMove(id: string): boolean {
  return moved.delete(id)
}

/** A move that failed changed nothing: its notes go. */
export function forgetOwnMove(ids: Iterable<string>): void {
  for (const id of ids) moved.delete(id)
}
