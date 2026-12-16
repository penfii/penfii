import { lazy, Suspense, useCallback, useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { resolveDocReferences } from './markdownProviders'
import { queryKeys } from '../../queryKeys'
import { useI18n } from '../../i18n/I18nProvider'
import type { MarkdownViewProps } from '../../markdown/MarkdownView'
import { fileContentUrl, type FileResolution } from '../../markdown/reference'
import { parseRefs } from '../../markdown/excerpt'
import { useSession } from '../identity/useSession'
import { previewKind } from '../files/kind'

const MarkdownView = lazy(() => import('../../markdown/MarkdownView').then((module) => ({ default: module.MarkdownView })))

/** The element id a heading link `#slug` points at in a body whose heading ids start with `prefix`. */
/** A smooth ride farther than this many screens is a long wait: the page jumps instead (L22). */
const SMOOTH_SCREENS = 3

let ride: { heading: HTMLElement; done: () => void } | null = null

/** The heading a smooth scroll is on its way to, until that scroll has ended (L22: Edit opens there, not in passing). */
export function headingInRide(): HTMLElement | null {
  return ride?.heading ?? null
}

function endRide() {
  if (!ride) return
  const { done } = ride
  ride = null
  done()
}

/**
 * Scrolls a heading to the top of the page, below the page's sticky bar, which would otherwise cover it. The bar's height
 * is read at the time (on a phone it wraps to more rows); a heading in a dialog (a Version preview) has no bar above it.
 * Near by it rides smoothly; farther than about three screens, or with reduced motion, it jumps.
 */
export function scrollToHeading(heading: HTMLElement) {
  const bar = heading.closest('dialog') ? null : heading.closest('.doc-page')?.querySelector<HTMLElement>('.doc-topbar')
  const covered = bar && getComputedStyle(bar).position === 'sticky' ? Math.ceil(bar.getBoundingClientRect().height) : 0
  heading.style.scrollMarginTop = covered ? `${covered + 12}px` : ''
  endRide()
  const distance = Math.abs(heading.getBoundingClientRect().top - covered)
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const smooth = !reduced && distance <= SMOOTH_SCREENS * window.innerHeight
  if (smooth) {
    // The ride ends with the scroll (`scrollend`, from whichever box scrolled), or when the person scrolls by hand (wheel,
    // touch). A browser without that event, or a scroll that never starts, ends it after a short while. A click (on Edit)
    // does not end it: that is when the heading asked for is needed.
    const stop = () => endRide()
    const timer = window.setTimeout(stop, 2000)
    document.addEventListener('scrollend', stop, { capture: true })
    window.addEventListener('wheel', stop, { capture: true, passive: true })
    window.addEventListener('touchstart', stop, { capture: true, passive: true })
    ride = {
      heading,
      done: () => {
        window.clearTimeout(timer)
        document.removeEventListener('scrollend', stop, { capture: true })
        window.removeEventListener('wheel', stop, { capture: true })
        window.removeEventListener('touchstart', stop, { capture: true })
      },
    }
  }
  heading.scrollIntoView?.({ behavior: smooth ? 'smooth' : 'instant', block: 'start' })
}

export function headingTargetId(prefix: string, hash: string): string | null {
  const slug = hash.replace(/^#/, '')
  if (!slug) return null
  try {
    return `${prefix}${decodeURIComponent(slug)}`
  } catch {
    return `${prefix}${slug}`
  }
}

/**
 * A Doc body (page, Version, template, comment). Heading ids carry a prefix so two bodies on one screen cannot collide, so a
 * heading link written as `[x](#slug)` is followed here: it scrolls to `anchorPrefix + slug` (default: this body's own prefix).
 */
export function DocMarkdown({ workspaceId, anchorPrefix, ...props }: MarkdownViewProps & { workspaceId: string; anchorPrefix?: string }) {
  const { t } = useI18n()
  const viewer = useSession().data?.id
  const fileIds = useMemo(() => parseRefs(props.source).filter((ref) => ref.kind === 'file').map((ref) => ref.id).sort(), [props.source])
  const files = useQuery({
    queryKey: queryKeys.docMarkdownFiles(workspaceId, viewer, fileIds),
    enabled: !!viewer && fileIds.length > 0,
    queryFn: ({ signal }) => resolveDocReferences(workspaceId, fileIds.map((id) => ({ kind: 'FILE', id })), signal),
  })
  const resolveFile = useCallback((id: string): FileResolution => {
    if (files.isFetching) return { state: 'loading' }
    const found = files.isSuccess ? files.data.find((file) => file.id === id) : undefined
    if (!found?.available || !found.filename) return { state: 'missing' }
    const preview = previewKind(found.mime)
    const kind = preview === 'csv' ? 'file' : preview
    return { state: 'ok', kind, name: found.filename, url: fileContentUrl(id), mime: found.mime ?? undefined, size: found.byteSize }
  }, [files.isFetching, files.isSuccess, files.data])
  const prefix = anchorPrefix ?? props.headingIdPrefix
  const outer = props.renderLink
  const renderLink = useCallback((href: string, children: ReactNode): ReactNode | undefined => {
    if (prefix !== undefined && href.startsWith('#') && href.length > 1) {
      return (
        <a
          href={href}
          onClick={(event) => {
            const id = headingTargetId(prefix, href)
            const heading = id ? document.getElementById(id) : null
            if (!heading) return
            event.preventDefault()
            scrollToHeading(heading)
          }}
        >
          {children}
        </a>
      )
    }
    return outer?.(href, children)
  }, [prefix, outer])
  return (
    <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
      <MarkdownView {...props} resolveFile={resolveFile} renderLink={renderLink} />
    </Suspense>
  )
}
