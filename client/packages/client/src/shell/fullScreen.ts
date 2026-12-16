/** The address parameter that gives the work region the whole window (`?full=1`). */
export const FULL_SCREEN_PARAM = 'full'

/** Only a Project's work view (Table) offers full screen, so an address elsewhere never hides the frame with no way out. */
const FULL_SCREEN_PATH = /\/projects\/[^/]+\/(?:work|board)\/?$/

/** True when the address asks for full screen where it is offered: the shell then gives the rail's and nav's room to the page. */
export function isFullScreenAddress(pathname: string, search: string): boolean {
  return FULL_SCREEN_PATH.test(pathname) && new URLSearchParams(search).get(FULL_SCREEN_PARAM) === '1'
}
