import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { useQueryClient } from '@tanstack/react-query'
import { newIdempotencyKey } from '@penfii/api-client'
import type { DocComment } from '@penfii/contracts'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { deriveFromComment, deriveFromSelection, rememberDocSource, sourceLink } from '../work/fromDoc'
import { CREATE_KEYS, CREATE_PANEL, setDocSourceParams } from '../work/panelParam'
import { isArchived } from '../spaces/lifecycle'

type DocFacts = { id: string; title: string; projectId: string | null; scopeProjectId: string | null }

/**
 * Opens the common Ticket form beside the Doc, from a selection of the page or from one of its comments (PFI-105). The
 * excerpt is kept for this tab under a short key (the address carries the key, never the text). The Doc's own Project
 * is the target when the person may create there (it is not archived and they take part and may edit); otherwise the
 * Project is chosen first. Nothing is written to the Doc.
 *
 * Who the person is and what they may do are read when they act, and waited for when they are not in yet: acting a
 * moment after the page opened must not send them to "choose the Project" because the Space had not arrived (a value
 * captured when the component last drew is whatever had arrived by then).
 */
export function useTicketFromDoc(doc: DocFacts) {
  const { workspaceId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const queryClient = useQueryClient()
  // The address as it is when the reads are in, not when the person pressed (they may have moved while this waited).
  const current = useRef(params)
  current.current = params
  return useCallback(
    async (part: { selection: string } | { comment: DocComment }) => {
      const commentId = 'comment' in part ? part.comment.id : undefined
      const link = sourceLink({ workspaceId, docId: doc.id, commentId, docTitle: doc.title })
      const [derived, space, me] = await Promise.all([
        'comment' in part ? deriveFromComment(part.comment.bodyMd, link) : deriveFromSelection(part.selection, link),
        // A read that fails leaves the Project to be chosen: the form still opens.
        queryClient.ensureQueryData(queries.space(workspaceId)).catch(() => undefined),
        queryClient.ensureQueryData(queries.me()).catch(() => undefined),
      ])
      const selKey = newIdempotencyKey()
      rememberDocSource(selKey, { docId: doc.id, commentId, docTitle: doc.title, derived })
      const next = new URLSearchParams(current.current)
      for (const key of CREATE_KEYS) next.delete(key)
      next.set('panel', CREATE_PANEL)
      const own = doc.projectId ?? doc.scopeProjectId
      const target = own ? space?.projects.find((project) => project.id === own) : undefined
      if (target && !isArchived(target) && target.participating !== false && target.canEdit !== false) next.set('newProject', target.id)
      if (me?.id) next.set('newAssignee', me.id)
      setDocSourceParams(next, { docId: doc.id, commentId, selKey })
      setParams(next)
    },
    [doc.id, doc.title, doc.projectId, doc.scopeProjectId, queryClient, setParams, workspaceId],
  )
}

/** The page's own block text of a selection, as the person sees it; null when nothing in the page body is selected. */
function selectedIn(container: HTMLElement | null): { text: string; range: Range } | null {
  const selection = window.getSelection()
  if (!container || !selection || selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) return null
  const text = selection.toString().trim()
  return text ? { text, range: range.cloneRange() } : null
}

/**
 * "Create ticket" for text selected in the page body. It never takes the selection away (the phone's own handles and
 * menu stay): a fixed button, below the selection on a desktop and at the bottom edge on a touch screen, and the
 * shortcut Alt+Shift+T for the keyboard. After the form closes the selection and the focus come back to the page.
 */
export function DocSelectionTicket({ containerRef, onCreate }: { containerRef: RefObject<HTMLElement | null>; onCreate: (text: string) => void }) {
  const { t } = useI18n()
  const [params] = useSearchParams()
  const [shown, setShown] = useState<{ text: string; top: number; bottom: number; left: number } | null>(null)
  const kept = useRef<Range | null>(null)
  // The scroll position of every scrolling area around the text when the form opened: focusing the form's first field can move the page
  // behind it (WebKit moved the page by about 50 px), and closing the form puts the page back where it was.
  const places = useRef<Array<[HTMLElement, number]>>([])
  const open = params.get('panel') === CREATE_PANEL
  useEffect(() => {
    if (open) return
    const update = () => {
      const found = selectedIn(containerRef.current)
      if (!found) {
        setShown(null)
        return
      }
      const box = found.range.getBoundingClientRect()
      setShown({ text: found.text, top: box.top, bottom: box.bottom, left: box.left })
    }
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [containerRef, open])
  const start = useCallback(
    (text: string) => {
      kept.current = selectedIn(containerRef.current)?.range ?? null
      places.current = []
      for (let up: HTMLElement | null = containerRef.current; up; up = up.parentElement) {
        if (up.scrollHeight > up.clientHeight) places.current.push([up, up.scrollTop])
      }
      onCreate(text)
    },
    [containerRef, onCreate],
  )
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.altKey && event.shiftKey && event.code === 'KeyT') || event.ctrlKey || event.metaKey) return
      const found = selectedIn(containerRef.current)
      if (!found) return
      event.preventDefault()
      start(found.text)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [containerRef, start])
  // The form closed (cancel, Back, success): the selection and the place in the page are as they were.
  const wasOpen = useRef(false)
  useEffect(() => {
    const closed = wasOpen.current && !open
    wasOpen.current = open
    if (!closed || !kept.current) return
    const range = kept.current
    kept.current = null
    const container = containerRef.current
    if (!container?.isConnected || !range.commonAncestorContainer.isConnected) return
    container.focus({ preventScroll: true })
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    for (const [area, top] of places.current) if (area.isConnected && area.scrollTop !== top) area.scrollTop = top
    places.current = []
  }, [open, containerRef])
  if (!shown || open) return null
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  // The design puts the pair above the selection on a desktop and below it on a phone, clear of the native handles.
  const top = coarse ? Math.min(shown.bottom + 36, window.innerHeight - 56) : Math.max(8, shown.top - 48)
  return (
    <div
      role="toolbar"
      aria-label={t('work.create.fromDoc.selection')}
      className="doc-selection-toolbar"
      style={{ top, left: Math.max(8, Math.min(shown.left, window.innerWidth - 240)) }}
      // A press must not move the focus or the selection out of the text before the click is handled.
      onMouseDown={(event) => event.preventDefault()}
    >
      <button type="button" onClick={() => void navigator.clipboard?.writeText(shown.text)}>{t('work.create.fromDoc.copy')}</button>
      <button type="button" aria-keyshortcuts="Alt+Shift+T" aria-label={t('work.create.fromDoc.selection')} onClick={() => start(shown.text)}>{t('work.create.fromDoc.menu')}</button>
    </div>
  )
}
