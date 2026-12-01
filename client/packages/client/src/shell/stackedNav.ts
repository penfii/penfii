import { useLayoutEffect, useSyncExternalStore, type RefObject } from 'react'
import { STACKED_MAX_WIDTH } from './paneWidth'

const STACKED_QUERY = `(max-width: ${String(STACKED_MAX_WIDTH)}px)`

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined
  const list = window.matchMedia(STACKED_QUERY)
  list.addEventListener('change', onChange)
  return () => list.removeEventListener('change', onChange)
}

/** True where the shell stacks (960px and below): the rail is a row at the top and the context nav sits above the page. */
export function useStacked(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (typeof window.matchMedia === 'function' ? window.matchMedia(STACKED_QUERY).matches : false),
    () => false,
  )
}

/** Room kept for the page under an open stacked nav, so its title shows; a target, not a fixed minimum. */
const PAGE_PREVIEW = 96
/** Under this the open nav stops keeping room for the page and takes what is visible (the toggle above it stays). */
const NAV_LIST_COMFORT = 120
/** The open list never gets less than this (two 44px rows), so it is never a zero-height list nobody can scroll. */
const NAV_LIST_FLOOR = 88

/**
 * Height an open stacked nav list may take: what is visible below its top edge (`visibleBottom`, the visual viewport, so
 * an on-screen keyboard counts), less the nav's own edge under the list (`belowList`), minus {@link PAGE_PREVIEW} for the page; on a short screen all of it, and never under
 * {@link NAV_LIST_FLOOR}. The stylesheet still caps it at 55dvh.
 */
export function stackedNavListHeight(visibleBottom: number, listTop: number, belowList = 0): number {
  const visible = Math.floor(visibleBottom - listTop - belowList)
  if (visible - PAGE_PREVIEW >= NAV_LIST_COMFORT) return visible - PAGE_PREVIEW
  return Math.max(NAV_LIST_FLOOR, visible)
}

/**
 * Keeps `--nav-list-max` on `host` up to date while an open stacked nav list (`list`) is shown, from the visual viewport:
 * it follows rotation, window resizes, zoom and an on-screen keyboard coming and going.
 */
export function useStackedNavHeight(active: boolean, host: RefObject<HTMLElement | null>, list: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = host.current
    if (!active || !element) return
    const update = () => {
      const listTop = list.current?.getBoundingClientRect().top
      if (listTop === undefined) return
      const viewport = window.visualViewport
      const viewportTop = viewport?.offsetTop ?? 0
      const viewportHeight = viewport?.height ?? window.innerHeight
      const bottom = viewportTop + viewportHeight
      const style = getComputedStyle(element)
      const below = (Number.parseFloat(style.paddingBottom) || 0) + (Number.parseFloat(style.borderBottomWidth) || 0)
      const rail = element.previousElementSibling
      // Keep measuring the list's inline position while the short-screen overlay is open.
      const inlineTop = rail?.matches('.rail')
        ? rail.getBoundingClientRect().bottom + listTop - element.getBoundingClientRect().top
        : listTop
      const visibleList = bottom - Math.max(inlineTop, viewportTop) - below
      const overlay = visibleList < NAV_LIST_FLOOR
      element.toggleAttribute('data-nav-overlay', overlay)
      element.style.setProperty('--nav-viewport-top', `${String(viewportTop)}px`)
      element.style.setProperty('--nav-viewport-height', `${String(viewportHeight)}px`)
      element.style.setProperty('--nav-list-max', `${String(stackedNavListHeight(bottom, inlineTop, below))}px`)
    }
    update()
    const viewport = window.visualViewport
    window.addEventListener('resize', update)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    return () => {
      window.removeEventListener('resize', update)
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      element.removeAttribute('data-nav-overlay')
      element.style.removeProperty('--nav-viewport-top')
      element.style.removeProperty('--nav-viewport-height')
      element.style.removeProperty('--nav-list-max')
    }
  }, [active, host, list])
}
