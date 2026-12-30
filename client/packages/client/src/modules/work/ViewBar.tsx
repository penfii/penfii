import { useCallback, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { Channel, LabelGroup, ProjectMember, ProjectPlanning, ProjectView, ScopeProject, TableColumn, TicketLabel, TicketType, ViewDefinition, ViewLayout, ViewTargetKind } from '@penfii/contracts'
import { useQuery } from '@tanstack/react-query'
import type { FavoriteItem } from '@penfii/contracts'
import { Button, Field } from '../../design/ui'
import { queries } from '../../data/queries'
import { FavoriteButton } from '../personal/SavedButtons'
import { useI18n } from '../../i18n/I18nProvider'
import { FilterPanel } from './FilterPanel'
import { Popover } from './Popover'
import { useIsMobile } from '../../design/useIsMobile'
import { useUrlText } from '../../app/useUrlText'
import { SORT_FIELDS, TABLE_COLUMNS, filterCount, groupsFor, layoutsFor, moveColumn, tableColumns } from './viewModel'
import { focusFirstOver } from '../../ui/countedInput'
import { VIEW_NAME_MAX } from '../../ui/fieldLimits'

export type ViewSaveError = 'nameTaken' | 'conflict' | 'forbidden' | 'generic' | 'lost' | null

/** The saved Views with the starred ones first (in Favorites order) and the rest after, in the order given. */
export function favoriteViewsFirst(views: ProjectView[], favorites: FavoriteItem[]): ProjectView[] {
  const starred = favorites.filter((item) => item.kind === 'VIEW').map((item) => item.targetId)
  const first = starred.map((id) => views.find((view) => view.id === id)).filter((view): view is ProjectView => view !== undefined)
  return [...first, ...views.filter((view) => !starred.includes(view.id))]
}

/**
 * The View controls above the Board: pick a saved View, then narrow, group and sort it. Changes
 * stay a draft in the URL until they are saved, so a shared View is never altered by browsing.
 */
export function ViewBar({
  workspaceId,
  target,
  layout,
  isAdmin,
  views,
  activeId,
  definition,
  dirty,
  labels,
  labelGroups = [],
  groupGone = false,
  onDismissGroupGone,
  members,
  types,
  planning,
  channels,
  projects,
  density,
  ownDisplay,
  onResetDisplay,
  onLayout,
  onSelect,
  onChange,
  onReset,
  onSave,
  onSaveAs,
  onRename,
  onDelete,
  actions,
}: {
  /** For each saved View's Favorite star. */
  workspaceId: string
  /** Where the person is looking from. A Project offers a Board; a Team or the Workspace do not. */
  target: ViewTargetKind
  layout: ViewLayout
  isAdmin: boolean
  views: ProjectView[]
  activeId: string | null
  definition: ViewDefinition
  dirty: boolean
  labels: TicketLabel[]
  /** The Project's Label groups: the filter is split by them and a Table or Board can group by one (PFI-169). */
  labelGroups?: LabelGroup[]
  /** The open View was grouped by a Label group that has been deleted: it shows the default grouping and says so once. */
  groupGone?: boolean
  onDismissGroupGone?: () => void
  members: ProjectMember[]
  types: TicketType[]
  planning: ProjectPlanning | undefined
  channels?: Channel[]
  /** The Projects of a Team or Workspace scope; absent in a Project. */
  projects?: ScopeProject[]
  /** The Table's density for this person. */
  density: 'basic' | 'compact'
  /** Whether this person has set a layout, density or columns of their own for this View. */
  ownDisplay: boolean
  /** Puts the layout, density and columns back to the View's own (or the product's default). */
  onResetDisplay: () => void
  onLayout: (layout: ViewLayout) => void
  onSelect: (id: string | null) => void
  onChange: (definition: ViewDefinition) => void
  onReset: () => void
  onSave: () => Promise<ViewSaveError>
  onSaveAs: (name: string, scope: 'PERSONAL' | 'PROJECT') => Promise<ViewSaveError>
  onRename: (name: string) => Promise<ViewSaveError>
  onDelete: () => Promise<ViewSaveError>
  /** Board-level controls that sit at the end of the same row (settings). */
  actions?: ReactNode
}) {
  const { t } = useI18n()
  const mobile = useIsMobile()
  // The box owns what is typed; the address follows it (X2-02).
  const search = useUrlText(definition.filter.text ?? '', (text) => onChange({ ...definition, filter: { ...definition.filter, text: text || null } }))
  const active = views.find((view) => view.id === activeId)
  const favorites = useQuery(queries.favorites(workspaceId))
  // The starred saved Views come first, in the person's Saved order; the others keep their own order.
  const ordered = favoriteViewsFirst(views, favorites.data ?? [])
  const count = filterCount(definition.filter)
  const groups = groupsFor(target, layout)
  const [error, setError] = useState<ViewSaveError>(null)
  const errorKey = error === 'lost' ? 'lost.done' : error ? (`view.error.${error}` as const) : null

  const row = useRef<HTMLDivElement>(null)
  const [scroll, setScroll] = useState({ back: false, forward: false })
  const measureScroll = useCallback(() => {
    const element = row.current
    if (!element) return
    const back = element.scrollLeft > 1
    const forward = element.scrollLeft + element.clientWidth < element.scrollWidth - 1
    setScroll((now) => (now.back === back && now.forward === forward ? now : { back, forward }))
  }, [])
  useLayoutEffect(() => {
    measureScroll()
    const element = row.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureScroll)
    observer.observe(element)
    for (const child of element.children) observer.observe(child)
    return () => observer.disconnect()
  }, [measureScroll])
  function scrollRow(direction: -1 | 1) {
    const element = row.current
    if (!element) return
    element.scrollBy?.({ left: direction * element.clientWidth * 0.8, behavior: 'smooth' })
  }

  async function run(action: () => Promise<ViewSaveError>): Promise<boolean> {
    const result = await action()
    setError(result)
    return result === null
  }

  const choices = (
    <>
      <Popover label={t('view.filter')} badge={count > 0 ? <span className="pop-count">{count}</span> : null}>
        {() => <FilterPanel filter={definition.filter} labels={labels} labelGroups={labelGroups} members={members} types={types} planning={planning} channels={channels} projects={projects} onChange={(filter) => onChange({ ...definition, filter })} />}
      </Popover>
      {mobile ? (
        <Popover label={t('view.sortGroup')} className="btn btn-secondary pop-trigger">
          {() => (
            <div className="filter-panel">
              <div className="filter-panel-head"><strong>{t('view.sortGroup')}</strong></div>
              <SortGroupControls definition={definition} groups={groups} labelGroups={target === 'PROJECT' ? labelGroups.filter((group) => layout !== 'BOARD' || group.selection === 'SINGLE') : []} onChange={onChange} />
            </div>
          )}
        </Popover>
      ) : (
        <div className="view-inline-order">
          <SortGroupControls definition={definition} groups={groups} labelGroups={target === 'PROJECT' ? labelGroups.filter((group) => layout !== 'BOARD' || group.selection === 'SINGLE') : []} onChange={onChange} />
        </div>
      )}
      <Popover label={t('view.display')} align="end">
        {() => <DisplayPanel definition={definition} layout={layout} wide={target !== 'PROJECT'} density={density} ownDisplay={ownDisplay} onResetDisplay={onResetDisplay} onChange={onChange} />}
      </Popover>
    </>
  )
  return (
    <div className="view-bar">
      <div className={['view-bar-line', scroll.back ? 'can-back' : '', scroll.forward ? 'can-forward' : ''].filter(Boolean).join(' ')}>
      {/* One row that does not wrap: when the controls do not fit it scrolls by itself, and the panels open over the page. */}
      <div ref={row} className="view-bar-row" data-pop-float onScroll={measureScroll}>
      <div className="view-tabs" role="group" aria-label={t('view.bar.label')}>
        <button type="button" className={activeId === null ? 'view-tab on' : 'view-tab'} aria-pressed={activeId === null} onClick={() => onSelect(null)}>
          {t('view.default')}
        </button>
        {ordered.map((view) => (
          <span key={view.id} className="view-tab-slot">
            <button type="button" className={view.id === activeId ? 'view-tab on' : 'view-tab'} aria-pressed={view.id === activeId} onClick={() => onSelect(view.id)} title={view.scope === 'PROJECT' ? t('view.shared') : undefined}>
              {view.name}
              {view.scope === 'PROJECT' ? <small className="view-tab-mark">{t('view.shared')}</small> : null}
            </button>
            {/* Beside the tab, never inside it: starring a View neither opens nor saves it. */}
            <FavoriteButton workspaceId={workspaceId} kind="VIEW" targetId={view.id} label={view.name} className="view-tab-star" />
          </span>
        ))}
        {active?.canEdit ? (
          <Popover label="⋯" wide>
            {(close) => (
              <ManageView
                key={active.id}
                name={active.name}
                onRename={(name) => run(() => onRename(name)).then((ok) => ok && close())}
                onDelete={() => run(onDelete).then((ok) => ok && close())}
              />
            )}
          </Popover>
        ) : null}
      </div>

      {layoutsFor(target).length > 1 ? (
        <div className="view-layouts" role="group" aria-label={t('view.layout')}>
          {layoutsFor(target).map((item) => (
            <button key={item} type="button" data-layout={item} className={item === layout ? 'view-layout on' : 'view-layout'} aria-pressed={item === layout} onClick={() => onLayout(item)}>
              {t(`view.layout.${item}`)}
            </button>
          ))}
        </div>
      ) : null}

      <div className="view-controls">
        <input
          type="search"
          className="view-search"
          aria-label={t('view.filter.text')}
          placeholder={t('view.filter.text')}
          {...search}
        />
        {/* On a phone they stay together: beside the search when all fit, else on a line of their own. */}
        {mobile ? <div className="view-choices">{choices}</div> : choices}
      </div>
      </div>
      {/* With a mouse, arrows say the row goes on and move it by most of its width; touch screens fade the edge instead. */}
      {scroll.back ? <button type="button" className="view-bar-hint" aria-label={t('workflow.scroll.back')} title={t('workflow.scroll.back')} onClick={() => scrollRow(-1)}>‹</button> : null}
      {scroll.forward ? <button type="button" className="view-bar-hint" aria-label={t('workflow.scroll.forward')} title={t('workflow.scroll.forward')} onClick={() => scrollRow(1)}>›</button> : null}
      {/* What must stay on the first screen (the Workflow) sits outside the scrolling row. */}
      {actions ? <div className="view-bar-fixed">{actions}</div> : null}
      </div>

      {groupGone ? (
        <div className="view-note" role="status">
          <span>{t('labelGroups.view.gone')}</span>
          <Button type="button" variant="ghost" onClick={onDismissGroupGone}>{t('labelGroups.view.goneOk')}</Button>
        </div>
      ) : null}

      {dirty || error ? (
        <div className="view-dirty" role="status">
          {dirty ? <span>{t('view.dirty')}</span> : null}
          {error && errorKey ? <span className="view-error" role="alert">{t(errorKey)}</span> : null}
          {dirty ? (
            <span className="view-dirty-actions">
              {active?.canEdit ? <Button type="button" onClick={() => void run(onSave)}>{t('view.save')}</Button> : null}
              <Popover label={active ? t('view.saveAs') : t('view.new')} align="end" wide>
                {(close) => <SaveAs canShare={isAdmin && target === 'PROJECT'} onSave={(name, scope) => run(() => onSaveAs(name, scope)).then((ok) => ok && close())} />}
              </Popover>
              <Button type="button" variant="ghost" onClick={() => { setError(null); onReset() }}>{t('view.reset')}</Button>
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/** Group, sort field and direction. The wide toolbar shows them inline and a phone inside one sheet; the controls are the same. */
function SortGroupControls({ definition, groups, labelGroups, onChange }: { definition: ViewDefinition; groups: readonly ViewDefinition['group'][]; labelGroups: readonly LabelGroup[]; onChange: (definition: ViewDefinition) => void }) {
  const { t } = useI18n()
  const { sort } = definition
  // A Label group is one more way to group; its option carries the group's id.
  const current = definition.group === 'LABEL_GROUP' ? `LABEL_GROUP:${definition.labelGroupId ?? ''}` : definition.group
  function pick(value: string) {
    if (value.startsWith('LABEL_GROUP:')) onChange({ ...definition, group: 'LABEL_GROUP', labelGroupId: value.slice('LABEL_GROUP:'.length) })
    else onChange({ ...definition, group: value as ViewDefinition['group'], labelGroupId: null })
  }
  return (
    <>
      <label className="view-select">
        <span>{t('view.group')}</span>
        <select value={current} onChange={(event) => pick(event.target.value)}>
          {groups.map((group) => (
            <option key={group} value={group}>{t(`view.group.${group}`)}</option>
          ))}
          {labelGroups.map((group) => (
            <option key={group.id} value={`LABEL_GROUP:${group.id}`}>{t('labelGroups.view.groupBy', { name: group.name })}</option>
          ))}
        </select>
      </label>
      <label className="view-select">
        <span>{t('view.sort')}</span>
        <select value={sort.field} onChange={(event) => onChange({ ...definition, sort: { ...sort, field: event.target.value as ViewDefinition['sort']['field'] } })}>
          {SORT_FIELDS.map((field) => (
            <option key={field} value={field}>{t(`view.sort.${field}`)}</option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="btn btn-secondary view-dir"
        aria-label={t(`view.sort.${sort.dir}`)}
        title={t(`view.sort.${sort.dir}`)}
        onClick={() => onChange({ ...definition, sort: { ...sort, dir: sort.dir === 'ASC' ? 'DESC' : 'ASC' } })}
      >
        {sort.dir === 'ASC' ? '↑' : '↓'}
      </button>
    </>
  )
}

/** Presentation only: nothing here changes which Tickets a View shows. */
function DisplayPanel({ definition, layout, wide, density, ownDisplay, onResetDisplay, onChange }: { definition: ViewDefinition; layout: ViewLayout; wide: boolean; density: 'basic' | 'compact'; ownDisplay: boolean; onResetDisplay: () => void; onChange: (definition: ViewDefinition) => void }) {
  const { t } = useI18n()
  const mobile = useIsMobile()
  const display = definition.display
  // The shown columns in their order, then the others in the order of the full set.
  const shown = tableColumns(definition, wide)
  const hidden = TABLE_COLUMNS.filter((column) => !shown.includes(column))
  const set = (patch: Partial<ViewDefinition['display']>) => onChange({ ...definition, display: { ...display, ...patch } })
  const fixed = (column: TableColumn) => column === 'KEY' || column === 'TITLE' || (wide && column === 'PROJECT')
  function store(list: TableColumn[]) {
    // An empty list means "the default set" (in its own order), so that set is stored as nothing.
    const defaults = tableColumns({ ...definition, display: { ...display, columns: [] } }, wide)
    const isDefault = list.length === defaults.length && list.every((item, index) => defaults[index] === item)
    set({ columns: isDefault ? [] : list })
  }
  function toggleColumn(column: TableColumn) {
    store(shown.includes(column) ? shown.filter((item) => item !== column) : [...shown, column])
  }
  const list = useRef<HTMLUListElement>(null)
  function move(column: TableColumn, step: -1 | 1) {
    store(moveColumn(shown, column, step))
    // The row moves in the list; the keyboard stays on its button (or the other one, at an end).
    requestAnimationFrame(() => {
      const buttons = list.current?.querySelectorAll<HTMLButtonElement>(`[data-column="${column}"]`)
      const same = [...(buttons ?? [])].find((button) => button.dataset.step === String(step) && !button.disabled)
      ;(same ?? [...(buttons ?? [])].find((button) => !button.disabled))?.focus()
    })
  }
  return (
    <div className="filter-panel">
      <div className="filter-panel-head">
        <strong>{t('view.display')}</strong>
      </div>
      <label className="filter-choice">
        <input type="checkbox" checked={display.subtasks} onChange={(event) => set({ subtasks: event.target.checked })} />
        <span>{t('view.display.subtasks')}</span>
      </label>
      {layout === 'TABLE' ? (
        <fieldset className="filter-group">
          <legend>{t('view.display.density')}</legend>
          {(['basic', 'compact'] as const).map((item) => (
            <label key={item} className="filter-choice">
              <input type="radio" name="table-density" checked={density === item} disabled={mobile} onChange={() => set({ compact: item === 'compact' })} />
              <span>{t(`view.display.density.${item}`)}</span>
            </label>
          ))}
          {mobile ? <small className="field-hint">{t('view.display.density.phone')}</small> : null}
        </fieldset>
      ) : null}
      {layout === 'TABLE' ? (
        <fieldset className="filter-group">
          <legend>{mobile ? t('view.display.fields') : t('view.display.columns')}</legend>
          <ul ref={list} className="column-choices">
            {[...shown, ...hidden].map((column) => {
              const at = shown.indexOf(column)
              const name = t(`view.column.${column}`)
              return (
                <li key={column} className="column-choice">
                  <label className="filter-choice">
                    <input type="checkbox" checked={at >= 0} disabled={fixed(column)} onChange={() => toggleColumn(column)} />
                    <span>{name}</span>
                  </label>
                  {at >= 0 && !mobile ? (
                    <span className="column-order">
                      <button type="button" className="icon-button" data-column={column} data-step="-1" disabled={at === 0} aria-label={t('view.display.moveEarlier', { column: name })} title={t('view.display.moveEarlier', { column: name })} onClick={() => move(column, -1)}>↑</button>
                      <button type="button" className="icon-button" data-column={column} data-step="1" disabled={at === shown.length - 1} aria-label={t('view.display.moveLater', { column: name })} title={t('view.display.moveLater', { column: name })} onClick={() => move(column, 1)}>↓</button>
                    </span>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </fieldset>
      ) : null}
      <p className="field-hint view-display-note">{t('view.display.personal')}</p>
      {ownDisplay ? <Button type="button" variant="ghost" onClick={onResetDisplay}>{t('view.display.reset')}</Button> : null}
    </div>
  )
}

function SaveAs({ canShare, onSave }: { canShare: boolean; onSave: (name: string, scope: 'PERSONAL' | 'PROJECT') => Promise<unknown> }) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'PERSONAL' | 'PROJECT'>('PERSONAL')
  const [busy, setBusy] = useState(false)
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    if (!name.trim() || busy) return
    setBusy(true)
    try {
      await onSave(name.trim(), scope)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="view-form" onSubmit={(event) => void submit(event)}>
      <Field label={t('view.name')} limit={{ value: name, max: VIEW_NAME_MAX }}>
        <input autoFocus value={name} onChange={(event) => setName(event.target.value)} />
      </Field>
      {canShare ? (
        <label className="field">
          <span>{t('view.scope')}</span>
          <select value={scope} onChange={(event) => setScope(event.target.value as 'PERSONAL' | 'PROJECT')}>
            <option value="PERSONAL">{t('view.scope.PERSONAL')}</option>
            <option value="PROJECT">{t('view.scope.PROJECT')}</option>
          </select>
          <small className="field-hint">{t('view.scope.help')}</small>
        </label>
      ) : null}
      <Button type="submit" disabled={!name.trim() || busy}>{t('view.create')}</Button>
    </form>
  )
}

function ManageView({ name, onRename, onDelete }: { name: string; onRename: (name: string) => Promise<unknown>; onDelete: () => Promise<unknown> }) {
  const { t } = useI18n()
  const [draft, setDraft] = useState(name)
  const [confirming, setConfirming] = useState(false)
  return (
    <div className="view-form">
      <form
        className="view-form"
        onSubmit={(event) => {
          event.preventDefault()
          if (focusFirstOver(event.currentTarget)) return
          if (draft.trim() && draft.trim() !== name) void onRename(draft.trim())
        }}
      >
        <Field label={t('view.rename')} limit={{ value: draft, max: VIEW_NAME_MAX }}>
          <input value={draft} onChange={(event) => setDraft(event.target.value)} />
        </Field>
        <Button type="submit" variant="secondary" disabled={!draft.trim() || draft.trim() === name}>{t('view.rename')}</Button>
      </form>
      {confirming ? (
        <div className="view-confirm">
          <p>{t('view.delete.confirm', { name })}</p>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" onClick={() => setConfirming(false)}>{t('view.cancel')}</Button>
            <Button type="button" onClick={() => void onDelete()}>{t('view.delete')}</Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant="ghost" onClick={() => setConfirming(true)}>{t('view.delete')}</Button>
      )}
    </div>
  )
}
