import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react'
import { useLocation } from 'react-router'
import type { ProjectBoard } from '@penfii/contracts'
import { Sheet } from '../../design/Sheet'
import { Button } from '../../design/ui'
import { CloseIcon, MoreIcon } from '../../design/icons'
import { useFloatingPanel, useOutsideDismiss } from '../../design/useFloatingPanel'
import { useIsMobile } from '../../design/useIsMobile'
import { useI18n } from '../../i18n/I18nProvider'
import { useSession } from '../identity'
import { BoardSettings } from './BoardSettings'
import { OVERLAY_MAX_WIDTH } from '../../shell/paneWidth'
import { ticketIdFromPanel } from './panelParam'
import { clearProjectDrafts, draftKey, readDraft, syncDraftOwner, writeDraft } from './workflowDrafts'

// ---- What is open: the Workflow or one column's menu, never both ------------------------------

type Active =
  | { kind: 'workflow'; stateId: string | null; returnTo: HTMLElement | null }
  | { kind: 'column'; stateId: string; view: 'menu' | 'wip' }
  | null

const WorkflowUi = createContext<{ active: Active; setActive: (next: Active) => void } | null>(null)

const OVERLAY_QUERY = `(max-width: ${String(OVERLAY_MAX_WIDTH)}px)`
function subscribeOverlay(onChange: () => void) {
  if (typeof window.matchMedia !== 'function') return () => undefined
  const list = window.matchMedia(OVERLAY_QUERY)
  list.addEventListener('change', onChange)
  return () => list.removeEventListener('change', onChange)
}
function useOverlayWidth(): boolean {
  return useSyncExternalStore(subscribeOverlay, () => (typeof window.matchMedia === 'function' ? window.matchMedia(OVERLAY_QUERY).matches : false), () => false)
}

/** The navigation state Project settings sends to open the Workflow once on the Work screen. */
export type OpenWorkflowIntent = { openWorkflow: string }
const consumedIntents = new Set<string>()

/**
 * Holds which of the Workflow popover and the column menus is open, for one Project's Work screen. It closes them when a
 * ticket panel comes over the Board (at 1180px and below) or the window crosses the phone width, and it opens the Workflow
 * once when Project settings sent the person here to do that.
 */
export function WorkflowUiProvider({ projectId, canManage, children }: { projectId: string; canManage: boolean; children: ReactNode }) {
  const [active, setActive] = useState<Active>(null)
  const session = useSession()
  syncDraftOwner(session.data?.id)
  const location = useLocation()
  const overlayWidth = useOverlayWidth()
  const mobile = useIsMobile()
  const covered = overlayWidth && ticketIdFromPanel(new URLSearchParams(location.search).get('panel')) !== null
  // A person who may no longer manage the Workflow has nothing to come back to.
  useEffect(() => {
    if (!canManage) clearProjectDrafts(projectId)
  }, [canManage, projectId])
  // Covered by a ticket panel, or turned across the phone width: the popover closes, its edits stay kept.
  useEffect(() => {
    if (covered) setActive(null)
  }, [covered])
  // Only a real change of the width clears it: React StrictMode runs every effect twice on mount, and that second run
  // would otherwise close what the intent below has just opened.
  const wasMobile = useRef(mobile)
  useEffect(() => {
    if (wasMobile.current === mobile) return
    wasMobile.current = mobile
    setActive(null)
  }, [mobile])
  // "Open workflow" in Project settings: handled once (a reload, Back or another Project never opens it again), and not
  // while a ticket panel covers the Board (the person reaches the button once it is closed).
  const intent = (location.state as Partial<OpenWorkflowIntent> | null)?.openWorkflow
  useEffect(() => {
    if (!intent || consumedIntents.has(location.key)) return
    consumedIntents.add(location.key)
    try {
      const state = window.history.state as { usr?: unknown } | null
      if (state && typeof state === 'object') window.history.replaceState({ ...state, usr: null }, '')
    } catch {
      // The kept key above already stops it from opening twice.
    }
    if (intent === projectId && !covered) setActive({ kind: 'workflow', stateId: null, returnTo: null })
  }, [intent, location.key, projectId, covered])
  return <WorkflowUi.Provider value={{ active, setActive }}>{children}</WorkflowUi.Provider>
}

function useWorkflowUi() {
  const value = useContext(WorkflowUi)
  if (!value) throw new Error('WorkflowUiProvider missing')
  return value
}

function focusBack(...targets: Array<HTMLElement | null | undefined>) {
  for (const target of targets) {
    if (target?.isConnected) {
      target.focus()
      return
    }
  }
  document.querySelector<HTMLElement>('.project-header h1, .product-main h1')?.focus()
}

// ---- The Workflow button and popover -----------------------------------------------------------

export function WorkflowIcon() {
  return (
    <svg className="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="8" width="6" height="8" rx="1.5" />
      <rect x="15.5" y="8" width="6" height="8" rx="1.5" />
      <path d="M8.5 12h7" />
    </svg>
  )
}

/**
 * The Workflow's own button, outside the toolbar's scrolling row so it is on the first screen at any width. It opens the
 * Workflow under it (inside the work area, its own scroll), or as a bottom sheet on a phone. Opening moves focus to the
 * popover's title; Escape and Close bring it back to whatever opened it.
 */
export function WorkflowButton({ projectId, board }: { projectId: string; board: ProjectBoard }) {
  const { t } = useI18n()
  const { active, setActive } = useWorkflowUi()
  const mobile = useIsMobile()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const titleId = useId()
  const open = active?.kind === 'workflow'
  const focusStateId = open ? active.stateId : null
  const returnTo = open ? active.returnTo : null
  const [width, setWidth] = useState(420)
  const { style, placed } = useFloatingPanel(open && !mobile, trigger, panel, { placement: 'block', align: 'end' })
  function close(restoreFocus: boolean) {
    setActive(null)
    if (restoreFocus) focusBack(returnTo, trigger.current)
  }
  useOutsideDismiss(open && !mobile, (reason) => close(reason === 'escape'), [trigger, panel])
  // Within the work area: never over a ticket panel beside the Board.
  useLayoutEffect(() => {
    if (!open || mobile) return
    const area = trigger.current?.closest('.product-main')?.getBoundingClientRect()
    setWidth(Math.max(240, Math.min(420, (area?.width ?? window.innerWidth) - 32)))
  }, [open, mobile])
  useEffect(() => {
    if (open && !mobile && placed && !focusStateId) heading.current?.focus()
  }, [open, mobile, placed, focusStateId])

  const body = <BoardSettings projectId={projectId} board={board} focusStateId={focusStateId} />
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="btn btn-secondary pop-trigger workflow-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? close(false) : setActive({ kind: 'workflow', stateId: null, returnTo: trigger.current }))}
      >
        <WorkflowIcon />
        <span className="workflow-trigger-label">{t('workflow.open')}</span>
      </button>
      {open && !mobile ? (
        <div ref={panel} className="workflow-panel" role="dialog" aria-labelledby={titleId} style={{ ...style, width }}>
          <div className="workflow-panel-head">
            <WorkflowIcon />
            <h2 ref={heading} id={titleId} tabIndex={-1}>{t('workflow.title')}</h2>
            <button type="button" className="icon-button" aria-label={t('close')} title={t('close')} onClick={() => close(true)}><CloseIcon /></button>
          </div>
          {body}
        </div>
      ) : null}
      <Sheet open={open && mobile} title={t('workflow.title')} onClose={() => close(true)}>
        {body}
      </Sheet>
    </>
  )
}

// ---- A column's ⋯ menu ------------------------------------------------------------------------

const ITEMS = '[role="menuitem"]:not([aria-disabled="true"])'

/**
 * A Board column's menu: its WIP limit (set it, or read it when the person does not manage the Workflow) and a way to this
 * State in the Workflow. It replaces the small gear that was hard to hit on a phone; the trigger is 32px, 44px on touch.
 * The menu and the Workflow are never open together: "Edit this state in workflow" closes the menu and opens the Workflow
 * on that State.
 */
export function ColumnMenu({
  projectId,
  stateId,
  name,
  wipLimit,
  canManage,
  onSetWip,
}: {
  projectId: string
  stateId: string
  name: string
  wipLimit: number | null
  canManage: boolean
  onSetWip: (limit: number | null) => Promise<boolean>
}) {
  const { t } = useI18n()
  const { active, setActive } = useWorkflowUi()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const open = active?.kind === 'column' && active.stateId === stateId
  const view = open ? active.view : 'menu'
  const { style, placed } = useFloatingPanel(open, trigger, panel, { placement: 'block', align: 'end' })
  function close(restoreFocus: boolean) {
    setActive(null)
    if (restoreFocus) trigger.current?.focus()
  }
  useOutsideDismiss(open, (reason) => close(reason === 'escape'), [trigger, panel])
  useEffect(() => {
    if (!open || !placed) return
    const target = view === 'wip' ? panel.current?.querySelector<HTMLElement>('input') : panel.current?.querySelector<HTMLElement>(ITEMS)
    target?.focus()
  }, [open, placed, view])

  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    if (view !== 'menu') return
    const items = [...(panel.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])]
    if (items.length === 0) return
    const at = items.indexOf(document.activeElement as HTMLElement)
    let next: number | null = null
    if (event.key === 'ArrowDown') next = (at + 1) % items.length
    if (event.key === 'ArrowUp') next = (at - 1 + items.length) % items.length
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = items.length - 1
    if (next !== null) {
      event.preventDefault()
      items[next]?.focus()
    }
    if (event.key === 'Tab') close(false)
  }

  const limitText = wipLimit === null ? null : String(wipLimit)
  return (
    <span className="column-menu">
      <button ref={trigger} type="button" className="col-menu-trigger" aria-label={t('workflow.column.menu', { name })} title={t('workflow.column.menu', { name })} aria-haspopup="menu" aria-expanded={open} onClick={() => (open ? close(false) : setActive({ kind: 'column', stateId, view: 'menu' }))}>
        <MoreIcon />
      </button>
      {open && view === 'menu' ? (
        <div ref={panel} className="menu-panel column-menu-panel" role="menu" aria-label={t('workflow.column.menu', { name })} style={style} onKeyDown={onMenuKey}>
          {canManage ? (
            <button type="button" role="menuitem" onClick={() => setActive({ kind: 'column', stateId, view: 'wip' })}>
              <span>{t('workflow.column.wip')}</span>
              <small>{limitText ? t('workflow.column.wipNow', { name, limit: limitText }) : t('workflow.column.wipNone', { name })}</small>
            </button>
          ) : (
            <div role="menuitem" aria-disabled="true" className="column-menu-info">
              <span>{limitText ? t('workflow.column.wipReadOnly', { limit: limitText }) : t('workflow.column.wipReadOnlyNone')}</span>
            </div>
          )}
          <button type="button" role="menuitem" onClick={() => setActive({ kind: 'workflow', stateId, returnTo: trigger.current })}>
            <span>{canManage ? t('workflow.column.edit') : t('workflow.column.view')}</span>
            <small>{t('workflow.column.editHint')}</small>
          </button>
        </div>
      ) : null}
      {open && view === 'wip' && canManage ? (
        <div ref={panel} className="pop-panel column-wip-panel" role="dialog" aria-label={t('work.wip.edit', { name })} style={style}>
          <WipForm projectId={projectId} stateId={stateId} name={name} limit={wipLimit} onSave={onSetWip} onDone={() => close(true)} />
        </div>
      ) : null}
    </span>
  )
}

/** The WIP limit form. What is typed is kept while the menu closes by itself and comes back; Cancel and a save forget it. */
function WipForm({ projectId, stateId, name, limit, onSave, onDone }: { projectId: string; stateId: string; name: string; limit: number | null; onSave: (limit: number | null) => Promise<boolean>; onDone: () => void }) {
  const { t } = useI18n()
  const key = draftKey.wip(projectId, stateId)
  const saved = limit === null ? '' : String(limit)
  const [restored] = useState(() => readDraft<string>(key) !== undefined)
  const [draft, setDraftState] = useState(() => readDraft<string>(key) ?? saved)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const parsed = draft.trim() === '' ? null : Number(draft)
  const valid = parsed === null || (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000)
  function setDraft(value: string) {
    setDraftState(value)
    writeDraft(key, value === saved ? undefined : value)
  }
  async function save(value: number | null) {
    if (!valid && value !== null) {
      setError(t('work.wip.invalid'))
      return
    }
    setBusy(true)
    // The result belongs to this State's edit, whether or not the form is still open when it arrives.
    const ok = await onSave(value)
    setBusy(false)
    if (ok) {
      writeDraft(key, undefined)
      onDone()
    } else setError(t('work.wip.error'))
  }
  return (
    <form className="view-form" onSubmit={(event) => { event.preventDefault(); void save(parsed) }}>
      {restored ? <p className="hint" role="status">{t('workflow.restored')}</p> : null}
      <label className="field">
        <span>{t('work.wip.edit', { name })}</span>
        <input type="number" min={1} max={1000} inputMode="numeric" aria-label={t('work.wip.field')} value={draft} onChange={(event) => { setDraft(event.target.value); setError('') }} />
      </label>
      <small className="field-hint">{t('work.wip.help')}</small>
      {error ? <p className="board-error" role="alert">{error}</p> : null}
      <div className="dialog-actions">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => { setDraft(''); void save(null) }}>{t('work.wip.clear')}</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => { writeDraft(key, undefined); onDone() }}>{t('workflow.cancel')}</Button>
        <Button type="submit" disabled={busy}>{t('work.wip.save')}</Button>
      </div>
    </form>
  )
}
