/**
 * ArrowUp in an empty composer edits the person's last message in the list around it (CC-27): the channel's for the
 * channel composer, the thread's for a thread reply box. The row is asked by an event, so the list and the composer stay
 * apart; it gives the focus back to `returnTo` when the edit ends.
 */
export const EDIT_MESSAGE_EVENT = 'penfii:edit-message'
export type EditMessageDetail = { returnTo: HTMLElement | null }

export function editLastMessage(from: Element | null): boolean {
  for (let scope = from?.parentElement ?? null; scope; scope = scope.parentElement) {
    if (!scope.querySelector('article.message')) continue
    const mine = scope.querySelectorAll<HTMLElement>('article.message[data-mine]')
    const last = mine[mine.length - 1]
    if (!last?.hasAttribute('data-editable')) return false
    const returnTo = from instanceof HTMLElement ? from : null
    last.dispatchEvent(new CustomEvent<EditMessageDetail>(EDIT_MESSAGE_EVENT, { detail: { returnTo } }))
    return true
  }
  return false
}
