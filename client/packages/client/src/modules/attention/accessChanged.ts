/** Dispatched on `window` when the signed-in person's access may have changed (a role, a grant, a channel): what shows titles asks again. */
export const ACCESS_CHANGED = 'penfii:access-changed'

export function announceAccessChanged(): void {
  window.dispatchEvent(new Event(ACCESS_CHANGED))
}
