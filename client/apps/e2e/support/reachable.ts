import type { Locator } from '@playwright/test'
import { expect } from './test'

/**
 * Every one of these controls can be seen and pressed where it is. Playwright's own click scrolls a clipped box to reach
 * what is inside it, which nobody can do with a mouse, so a click does not notice a menu that is cut off.
 */
export async function expectReachable(controls: Locator): Promise<void> {
  await expect(controls.first()).toBeVisible()
  await expect.poll(() => controls.evaluateAll((all) => all.filter((control) => {
    const box = control.getBoundingClientRect()
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    return top === null || !control.contains(top)
  }).map((control) => control.textContent)), { message: 'controls that are cut off or covered' }).toEqual([])
}
