import type { Locator } from '@playwright/test'

/**
 * Presses a button in the footer of the Ticket panel (Archive, Unarchive, Move to trash) with the keyboard.
 *
 * The footer is at the end of a long panel. Scrolling the panel makes its header compact (the title joins the key and the
 * tools wrap to a second line: PFI-107), which makes the header about 27 px taller, so everything under it, the footer
 * buttons included, moves down while the scroll is being handled. A mouse click is a press and a release some milliseconds
 * apart (Playwright: scroll into view, move, press, release): when the move comes between them the release lands on
 * another element, the browser sends the click to their common parent (the panel) and the button never hears it. Under a
 * slow WebKit this was 3 of 60 runs: the button focused, no confirmation. A key press has no position: focusing the button
 * brings it into view as Tab would, and Enter is delivered to the focused button wherever the layout is by then.
 */
export async function pressInTicketFooter(button: Locator): Promise<void> {
  await button.focus()
  await button.press('Enter')
}
