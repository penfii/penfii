import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect } from './test'

/**
 * The scaled-browser projects of `playwright.config.ts` (PFI-115): `chromium-zoom200`, `firefox-zoom400`, ... .
 * `real` says the engine was started at that device-pixel scale (Chromium, Firefox); WebKit gets the same CSS size and
 * device pixel ratio from the context, which is a substitute for a zoomed window and is reported as one.
 */
export function scaledProject(info: TestInfo): { scale: number; engine: string; real: boolean } {
  const match = /^(chromium|firefox|webkit)-zoom(\d+)$/.exec(info.project.name)
  if (!match) throw new Error(`${info.project.name} is not a scaled-browser project`)
  return { engine: match[1], scale: Number(match[2]) / 100, real: match[1] !== 'webkit' }
}

/** 200 %: a 1280x720 window (640x360 CSS px). 400 %: 320x256 CSS px, the WCAG 2.2 reflow condition (1.4.10). */
export function scaledViewport(scale: number): { width: number; height: number } {
  return { width: 1280 / scale, height: scale === 4 ? 256 : 720 / scale }
}

/**
 * Firefox starts its window at a size of its own: ask for the CSS size the scale gives. Chromium is sized by its flag, and a
 * viewport override there would reset the device pixel ratio to 1, so it is left alone; WebKit's context already has both.
 */
export async function fitScaledWindow(page: Page, info: TestInfo): Promise<void> {
  const { scale, engine } = scaledProject(info)
  if (engine !== 'firefox') return
  await page.setViewportSize(scaledViewport(scale))
}

/** The page's own width against the window's: a page that scrolls sideways is wider than the window it sits in. */
export function pageSideways(page: Page): Promise<{ page: number; window: number }> {
  return page.evaluate(() => ({ page: document.documentElement.scrollWidth, window: window.innerWidth }))
}

/** What the browser reports about itself, written into the evidence so a run says what it ran at. */
export function scaleFacts(page: Page): Promise<{ innerWidth: number; innerHeight: number; devicePixelRatio: number }> {
  return page.evaluate(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight, devicePixelRatio: window.devicePixelRatio }))
}

/**
 * The control can be reached by scrolling: bring it to the middle of its scroll areas, then it is inside the window and is the
 * thing at its own centre (not covered by a sticky bar or another layer). A control below the fold of a scrolling area passes;
 * one that no scrolling reaches does not.
 */
export async function expectReachableByScrolling(control: Locator): Promise<void> {
  await expect(control.first()).toBeVisible()
  await control.first().evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }))
  await expect.poll(() => control.first().evaluate((element) => {
    const box = element.getBoundingClientRect()
    const inside = box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth + 1 && box.bottom <= window.innerHeight + 1
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    const covered = top !== null && !element.contains(top)
    return inside && !covered ? 'reachable' : `box ${Math.round(box.left)},${Math.round(box.top)} ${Math.round(box.width)}x${Math.round(box.height)} in a ${window.innerWidth}x${window.innerHeight} window; at its centre: ${top ? `${top.tagName}.${String(top.className).slice(0, 60)} position=${getComputedStyle(top).position} top=${Math.round(top.getBoundingClientRect().top)} bottom=${Math.round(top.getBoundingClientRect().bottom)}` : 'nothing'}; scrollers: ${[...document.querySelectorAll('*')].filter((e) => e.scrollHeight > e.clientHeight + 1 && ['auto', 'scroll'].includes(getComputedStyle(e).overflowY)).map((e) => `${e.tagName}.${String(e.className).slice(0, 30)}@${Math.round(e.scrollTop)}`).join(' ')}`
  }), { message: 'the control is inside the window and uncovered after scrolling it into view' }).toBe('reachable')
}
