/**
 * After the box closes the comment's Edit button is drawn again; the keyboard goes back to it (it carries
 * `data-edit-comment="<id>"`), as it would to the control that opened a dialog.
 */
export function focusEditButton(list: HTMLElement | null, commentId: string): void {
  window.requestAnimationFrame(() => list?.querySelector<HTMLElement>(`[data-edit-comment="${commentId}"]`)?.focus())
}
