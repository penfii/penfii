import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { floatingMenuPosition } from '../../design/floatingPosition'
import { useI18n } from '../../i18n/I18nProvider'
import { useSectionFold } from '../layoutPrefs'
import './sidebarSection.css'

/**
 * One section of a sidebar (PFI-155, design 20): the Project's Documents and Chat, the global Chat groups, the global Documents. They all
 * use this header and these rules, so a section folds, adds and counts the same way wherever it is.
 *
 * - The whole header is the fold button (`aria-expanded`, `aria-controls`): chevron, label, and the unread total only while folded.
 * - "+" is a button of its own that is always shown when `add` is given (a person who may not create gets no `add`, not a dead button).
 * - What the person folded stays folded, also when they move into the section (`foldKey`, kept in this browser); the item they are on is then
 *   shown as one row under the header (`current`). A section nobody folded is open.
 * - Loading, failure with a retry and the empty line belong to the section: the others keep working.
 *
 * `children` are the rows. A drag over the header (chat groups) can open a folded section for a moment: `onHeaderDragOver` / `onHeaderDrop`.
 */
/** The "+" of a header: one action runs at once, several open a small menu. `label` names the button. */
export type SectionAdd = { label: string; items: Array<{ id: string; label: string; run: () => void }> }

export type SidebarSectionState = { kind: 'loading' } | { kind: 'error'; message: string; onRetry: () => void } | { kind: 'empty'; message: ReactNode }

export function SidebarSection({
  foldKey,
  startFolded = false,
  title,
  badge = 0,
  badgeLabel,
  add,
  menu,
  current,
  state,
  dropOn = false,
  draggable = false,
  onHeaderDragStart,
  onHeaderDragOver,
  onHeaderDrop,
  onPeekChange,
  className,
  children,
}: {
  foldKey: string
  /** Folded until the person opens it (a rarely wanted group). */
  startFolded?: boolean
  title: string
  /** The unread total, shown on the folded header only: an open section shows each row's own count. */
  badge?: number
  badgeLabel?: string
  add?: SectionAdd
  /** Something after the "+" (the chat group's own menu). */
  menu?: ReactNode
  /** The row of the page the person is on, shown under a folded header. */
  current?: ReactNode
  state?: SidebarSectionState
  dropOn?: boolean
  draggable?: boolean
  onHeaderDragStart?: (event: ReactDragEvent<HTMLButtonElement>) => void
  onHeaderDragOver?: (event: ReactDragEvent<HTMLButtonElement>) => void
  onHeaderDrop?: (event: ReactDragEvent<HTMLButtonElement>) => void
  /** Told while a drag holds a folded section open, so the page can tell which rows are shown. */
  onPeekChange?: (peeking: boolean) => void
  className?: string
  children: ReactNode
}) {
  const { t } = useI18n()
  const bodyId = useId()
  const [folded, setFolded] = useSectionFold(foldKey, startFolded)
  const [peek, setPeek] = useState(false)
  const peekTimer = useRef<number | null>(null)
  const shown = !folded || peek
  const peeking = useRef(onPeekChange)
  peeking.current = onPeekChange
  useEffect(() => peeking.current?.(peek), [peek])
  // A group opened by hovering closes again when the drag ends, wherever it ended.
  useEffect(() => {
    if (!peek) return undefined
    const done = () => {
      if (peekTimer.current != null) window.clearTimeout(peekTimer.current)
      peekTimer.current = null
      setPeek(false)
    }
    document.addEventListener('dragend', done)
    document.addEventListener('drop', done)
    return () => {
      document.removeEventListener('dragend', done)
      document.removeEventListener('drop', done)
    }
  }, [peek])
  useEffect(() => () => { if (peekTimer.current != null) window.clearTimeout(peekTimer.current) }, [])
  function armPeek() {
    if (!folded || peekTimer.current != null) return
    peekTimer.current = window.setTimeout(() => setPeek(true), 600)
  }
  function clearPeek() {
    if (peekTimer.current != null) window.clearTimeout(peekTimer.current)
    peekTimer.current = null
    setPeek(false)
  }
  const countText = badge > 0 ? (badgeLabel ?? t('shell.section.unread', { count: String(badge) })) : ''
  return (
    <section
      className={['tree-block', 'side-section', dropOn ? 'drop-on' : '', className ?? ''].filter(Boolean).join(' ')}
      onDragLeave={(event) => {
        // Browsers often leave relatedTarget empty during a drag, so judge by where the pointer is.
        const box = event.currentTarget.getBoundingClientRect()
        const inside = event.clientX > box.left && event.clientX < box.right && event.clientY > box.top && event.clientY < box.bottom
        if (!inside) clearPeek()
      }}
    >
      <div className="tree-fold-row side-section-head">
        <h3 className="side-section-title">
          <button
            type="button"
            className="tree-fold side-section-toggle"
            draggable={draggable}
            aria-expanded={shown}
            aria-controls={bodyId}
            onClick={() => {
              setFolded(shown)
              setPeek(false)
            }}
            onDragStart={onHeaderDragStart}
            onDragOver={(event) => {
              onHeaderDragOver?.(event)
              if (event.defaultPrevented) armPeek()
            }}
            onDrop={(event) => {
              onHeaderDrop?.(event)
              if (event.defaultPrevented) clearPeek()
            }}
          >
            <svg className="side-section-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <span className="side-section-label">{title}</span>
            {!shown && badge > 0 ? (
              <>
                <span className="unread-count" aria-hidden="true">{badge}</span>
                <span className="visually-hidden">{countText}</span>
              </>
            ) : null}
          </button>
        </h3>
        {menu}
        {add && add.items.length > 0 ? <AddButton add={add} /> : null}
      </div>
      <div id={bodyId} className="side-section-body" hidden={!shown && !current}>
        {shown ? <SectionBody state={state}>{children}</SectionBody> : current ? <ul className="side-section-current conv-list"><li>{current}</li></ul> : null}
      </div>
    </section>
  )
}

function SectionBody({ state, children }: { state?: SidebarSectionState; children: ReactNode }) {
  const { t } = useI18n()
  const [retrying, setRetrying] = useState(false)
  if (state?.kind === 'loading') {
    return (
      <div className="side-section-skeleton" role="status" aria-busy="true">
        <span className="visually-hidden">{t('loading')}</span>
        <span /><span /><span />
      </div>
    )
  }
  if (state?.kind === 'error') {
    return (
      <p className="tree-empty side-section-error" role="alert">
        {state.message}{' '}
        <button
          type="button"
          className="tree-more"
          disabled={retrying}
          onClick={() => {
            setRetrying(true)
            state.onRetry()
            window.setTimeout(() => setRetrying(false), 600)
          }}
        >
          {retrying ? t('shell.section.retrying') : t('shell.section.retry')}
        </button>
      </p>
    )
  }
  if (state?.kind === 'empty') return <p className="tree-empty side-section-empty">{state.message}</p>
  return <>{children}</>
}

function AddButton({ add }: { add: SectionAdd }) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<ReturnType<typeof floatingMenuPosition> | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const single = add.items.length === 1 ? add.items[0] : undefined
  // The menu is placed against the window, not inside the clipped list: a header near the foot of the window opens it upward.
  useEffect(() => {
    if (!open) return undefined
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!root.current?.contains(target) && !menu.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside, true)
    return () => document.removeEventListener('pointerdown', closeOutside, true)
  }, [open])
  useLayoutEffect(() => {
    if (!open) { setPosition(null); return undefined }
    const update = () => {
      const anchor = trigger.current?.getBoundingClientRect()
      const popup = menu.current?.getBoundingClientRect()
      if (!anchor || !popup) return
      setPosition(floatingMenuPosition(anchor, popup, { width: window.innerWidth, height: window.innerHeight }))
    }
    update()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    if (menu.current) observer?.observe(menu.current)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => { observer?.disconnect(); window.removeEventListener('resize', update); window.removeEventListener('scroll', update, true) }
  }, [open])
  // A hidden menu item cannot take the focus: wait for the measured, visible render.
  useEffect(() => { if (open && position) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus() }, [open, position])
  const close = () => { setOpen(false); trigger.current?.focus() }
  return (
    <div className="popover side-section-add-wrap" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="side-section-add"
        aria-label={add.label}
        title={add.label}
        aria-haspopup={single ? undefined : 'menu'}
        aria-expanded={single ? undefined : open}
        onClick={() => (single ? single.run() : setOpen((value) => !value))}
        onKeyDown={(event) => { if (event.key === 'Escape' && open) { event.stopPropagation(); close() } }}
      >
        +
      </button>
      {open ? createPortal(
        <div
          ref={menu}
          className="menu-panel floating-nav-menu"
          style={position ? { top: position.top, left: position.left, maxHeight: position.maxHeight, maxWidth: position.maxWidth, minWidth: 0, visibility: 'visible' } : { visibility: 'hidden' }}
          role="menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.stopPropagation(); close() }
            const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')]
            const at = items.indexOf(document.activeElement as HTMLElement)
            const next = event.key === 'ArrowDown' ? (at + 1) % items.length : event.key === 'ArrowUp' ? (at - 1 + items.length) % items.length : -1
            if (next >= 0) { event.preventDefault(); items[next]?.focus() }
          }}
        >
          {add.items.map((item) => (
            <button key={item.id} type="button" role="menuitem" onClick={() => { setOpen(false); item.run() }}>{item.label}</button>
          ))}
        </div>, document.body,
      ) : null}
    </div>
  )
}
