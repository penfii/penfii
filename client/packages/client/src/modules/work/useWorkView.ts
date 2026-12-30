import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { withSignal } from '@penfii/api-client'
import type { ProjectView, TableColumn, ViewDefinition, ViewLayout, ViewTargetKind } from '@penfii/contracts'
import { api } from '../../api'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { useSession } from '../identity'
import { queryKeys } from '../../data/queryKeys'
import { errorCode } from './ticketModel'
import type { ViewSaveError } from './ViewBar'
import { defaultDefinition, definitionFromParams, fitLayout, layoutFromParams, layoutOf, layoutsFor, paramsWithDraft, resolveLabelGroups, sameDefinition, startsCompact } from './viewModel'
import { hasPrefs, prefsKey, readPrefs, writePrefs, type DisplayPrefs } from './displayPrefs'
import { noAnswer, useRetryKey } from '../../ui/lostAnswer'

/** The place a person is looking from. It decides the Views offered and the layouts available. */
export type WorkTarget =
  | { kind: 'PROJECT'; workspaceId: string; projectId: string }
  | { kind: 'TEAM'; workspaceId: string; teamId: string }
  | { kind: 'WORKSPACE'; workspaceId: string }

export function targetKey(target: WorkTarget): string {
  return target.kind === 'PROJECT' ? target.projectId : target.kind === 'TEAM' ? `team:${target.teamId}` : `workspace:${target.workspaceId}`
}

const LAST_VIEW_KEY = 'penfii.work.view.'

function readLastView(key: string): string | null {
  try {
    return localStorage.getItem(LAST_VIEW_KEY + key)
  } catch {
    return null
  }
}

function writeLastView(key: string, id: string | null) {
  try {
    if (id) localStorage.setItem(LAST_VIEW_KEY + key, id)
    else localStorage.removeItem(LAST_VIEW_KEY + key)
  } catch {
    // The choice still applies for this visit.
  }
}

const GROUP_GONE_KEY = 'penfii.work.view.groupGone.'

function seenGroupGone(key: string): boolean {
  try {
    return localStorage.getItem(GROUP_GONE_KEY + key) !== null
  } catch {
    return false
  }
}

function markGroupGone(key: string) {
  try {
    localStorage.setItem(GROUP_GONE_KEY + key, '1')
  } catch {
    // The note may show again on the next visit.
  }
}

const LAST_QUERY_KEY = 'penfii.work.query.'

/** What of the address is the person's way of looking (View, filter, search, sort, layout): not an open panel, a form or full screen. */
export function lastingQuery(params: URLSearchParams): string {
  const kept = new URLSearchParams()
  for (const [name, value] of params) if (name !== 'panel' && name !== 'full' && !name.startsWith('new')) kept.append(name, value)
  return kept.toString()
}

/** The Work query of a Project for this browser tab's session (M46): a tab link without one opens the last one again. */
function readLastQuery(key: string): string | null {
  try {
    return sessionStorage.getItem(LAST_QUERY_KEY + key)
  } catch {
    return null
  }
}

function writeLastQuery(key: string, query: string) {
  try {
    sessionStorage.setItem(LAST_QUERY_KEY + key, query)
  } catch {
    // Without storage the tab opens with all work, as before.
  }
}

function viewError(cause: unknown): ViewSaveError {
  const code = errorCode(cause)
  if (code === 'view_name_taken') return 'nameTaken'
  if (code === 'version_conflict') return 'conflict'
  if (code === 'forbidden') return 'forbidden'
  return noAnswer(cause) ? 'lost' : 'generic'
}

export function viewsQueryKey(target: WorkTarget): readonly unknown[] {
  return target.kind === 'PROJECT' ? queryKeys.projectViews(target.projectId) : queryKeys.wideViews(target.kind, targetKey(target))
}

export function viewsQuery(target: WorkTarget) {
  return queryOptions({
    queryKey: viewsQueryKey(target),
    queryFn: ({ signal }) => withSignal(signal, () =>
      target.kind === 'PROJECT'
        ? api.getProjectViews(target.projectId)
        : target.kind === 'TEAM'
          ? api.getWideViews(target.workspaceId, { kind: 'TEAM', teamId: target.teamId })
          : api.getWideViews(target.workspaceId, { kind: 'WORKSPACE' })),
  })
}

/**
 * The state of a View in one place: the saved Views, which one is open, and the unsaved draft.
 * The draft lives in the URL (definition and layout), so a refresh and a shared link keep it, and
 * browsing never changes a saved or shared View. The place decides everything else: a Project
 * offers Board, List and Table; a Team or the Workspace offer List and Table.
 */
export function useWorkView(target: WorkTarget, onMissing: () => void) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const kind: ViewTargetKind = target.kind
  const key = targetKey(target)
  const views = useQuery(viewsQuery(target))
  const viewList: ProjectView[] = views.data ?? []
  const { keyFor, forget } = useRetryKey()
  const activeParam = params.get('v')
  const active = viewList.find((view) => view.id === activeParam)
  // The Project's Label groups: a View grouped by one that has been deleted shows the default grouping instead (PFI-169).
  const labelGroupQuery = useQuery({ ...queries.labelGroups(target.kind === 'PROJECT' ? target.projectId : ''), enabled: target.kind === 'PROJECT', staleTime: 60_000 })
  const labelGroups = labelGroupQuery.data
  const fallbackGroup = defaultDefinition(kind).group
  const savedBase: ViewDefinition = active?.definition ?? defaultDefinition(kind)
  const base: ViewDefinition = resolveLabelGroups(savedBase, labelGroups, fallbackGroup)
  const settle = useCallback(
    (definition: ViewDefinition, forLayout: ViewLayout) => fitLayout(resolveLabelGroups(definition, labelGroups, fallbackGroup), kind, forLayout, labelGroups),
    [labelGroups, fallbackGroup, kind],
  )
  // The person's own display of this View (layout, density, columns) is kept on this device and is never part of the View.
  const session = useSession()
  const userId = session.data?.id ?? 'anonymous'
  const missingPlanningIds = active?.missingPlanningIds?.slice().sort().join(',')
  const missingPlanningKey = missingPlanningIds && `penfii.work.view.planningGone.${userId}.${active?.id}.${missingPlanningIds}`
  const notifiedPlanning = useRef(new Set<string>())
  useEffect(() => {
    if (!missingPlanningKey || notifiedPlanning.current.has(missingPlanningKey)) return
    notifiedPlanning.current.add(missingPlanningKey)
    try {
      if (localStorage.getItem(missingPlanningKey)) return
      localStorage.setItem(missingPlanningKey, '1')
    } catch {
      // The notice still shows once for this visit.
    }
    notify({ message: t('planning.delete.viewAdjusted') })
  }, [missingPlanningKey, t])
  const storeKey = prefsKey(userId, key, active?.id ?? null)
  const [prefsTick, setPrefsTick] = useState(0)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const prefs: DisplayPrefs = useMemo(() => readPrefs(storeKey), [storeKey, prefsTick])
  const savePrefs = useCallback(
    (next: DisplayPrefs) => {
      writePrefs(storeKey, next)
      setPrefsTick((tick) => tick + 1)
    },
    [storeKey],
  )
  // Priority: the person's own choice, then what the saved View records, then the product's default.
  const baseLayout: ViewLayout = layoutOf(active?.layout, kind)
  const paramText = params.toString()
  const [draft, setLocalDraft] = useState<ViewDefinition | null>(() => definitionFromParams(params, defaultDefinition(kind).group))
  const urlLayout = layoutFromParams(params, kind)
  const layout: ViewLayout = urlLayout ?? (prefs.layout && layoutsFor(kind).includes(prefs.layout) ? prefs.layout : baseLayout)
  const askedLayout = params.get('layout')?.toUpperCase()
  const comesFromList = askedLayout === 'LIST' || (askedLayout === undefined && startsCompact(active ? active.layout : null, kind))
  const density: 'basic' | 'compact' = prefs.density ?? (comesFromList || base.display.compact ? 'compact' : 'basic')
  const columns: TableColumn[] = prefs.columns ?? base.display.columns
  const fitted = settle(draft ?? base, layout)
  const definition: ViewDefinition = { ...fitted, display: { subtasks: fitted.display.subtasks, compact: density === 'compact', columns } }
  // Only what the View shows can be an unsaved change. Layout, density and columns are the person's own.
  const dirty = draft !== null && !sameDefinition(draft, base)
  const missing = activeParam !== null && views.isSuccess && !active
  // The View was grouped by a Label group that is gone: it is told once, on the View's own header.
  // The server says so itself when it fell back (it reads such a View with the default grouping); a group deleted since the list was read is seen here.
  const goneGroupId = active?.missingLabelGroupId ?? (labelGroups && savedBase.group === 'LABEL_GROUP' && base.group !== 'LABEL_GROUP' ? (savedBase.labelGroupId ?? '') : null)
  const groupGoneKey = active && goneGroupId !== null ? `${userId}.${active.id}.${goneGroupId}` : null
  const [, setNoteTick] = useState(0)
  const labelGroupGone = groupGoneKey !== null && !seenGroupGone(groupGoneKey)
  const dismissLabelGroupGone = useCallback(() => {
    if (groupGoneKey) markGroupGone(groupGoneKey)
    setNoteTick((tick) => tick + 1)
  }, [groupGoneKey])

  // A change of the URL from elsewhere (back, a link) wins over the local copy.
  useEffect(() => {
    const fromUrl = definitionFromParams(new URLSearchParams(paramText), defaultDefinition(kind).group)
    setLocalDraft((current) => {
      const same = fromUrl ? current !== null && sameDefinition(fromUrl, current) : current === null || sameDefinition(current, base)
      return same ? current : fromUrl
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramText])

  // An address written by hand (no `d=1`) is rewritten into the form the page itself writes.
  useEffect(() => {
    if (!views.isSuccess && activeParam !== null) return
    const current = new URLSearchParams(paramText)
    if (current.get('d') === '1') return
    const fromUrl = definitionFromParams(current, defaultDefinition(kind).group)
    if (!fromUrl) return
    setParams((existing) => paramsWithDraft(existing, fromUrl, base), { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramText, views.isSuccess])

  // The last saved View comes back when the place is opened without one in the address.
  const restored = useRef(false)
  useEffect(() => {
    if (!views.isSuccess || restored.current) return
    restored.current = true
    if (lastingQuery(params) !== '') return
    // In a Project the whole query of this session comes back first: the search, filter and View the person left (M46).
    const lastQuery = target.kind === 'PROJECT' ? readLastQuery(key) : null
    if (lastQuery) {
      setParams((current) => {
        const next = new URLSearchParams(lastQuery)
        for (const [name, value] of current) if (lastingQuery(new URLSearchParams([[name, value]])) === '') next.append(name, value)
        return next
      }, { replace: true })
      return
    }
    const last = readLastView(key)
    if (last && views.data.some((view) => view.id === last)) {
      setParams((current) => {
        const next = new URLSearchParams(current)
        next.set('v', last)
        return next
      }, { replace: true })
    }
  }, [views.isSuccess, views.data, key, params, setParams, target.kind])

  // Every change of the way of looking is the one to come back to in this session; not before the check above has run.
  useEffect(() => {
    if (!restored.current || target.kind !== 'PROJECT') return
    writeLastQuery(key, lastingQuery(new URLSearchParams(paramText)))
  }, [paramText, key, target.kind, views.isSuccess])

  // A View deleted elsewhere falls back to all work instead of showing nothing.
  useEffect(() => {
    if (!missing) return
    onMissing()
    writeLastView(key, null)
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.delete('v')
      return next
    }, { replace: true })
  }, [missing, key, setParams, onMissing])

  const setDefinition = useCallback(
    (next: ViewDefinition) => {
      // A change of density or columns is the person's own display, not a change to the View.
      const display = next.display
      if (display.compact !== (density === 'compact') || display.columns.join() !== columns.join()) {
        savePrefs({ ...prefs, density: display.compact ? 'compact' : 'basic', columns: display.columns })
      }
      setLocalDraft(sameDefinition(next, base) ? null : next)
      setParams((current) => paramsWithDraft(current, next, base), { replace: true })
    },
    [base, columns, density, prefs, savePrefs, setParams],
  )

  const setLayout = useCallback(
    (next: ViewLayout) => {
      if (!layoutsFor(kind).includes(next)) return
      // Switching to a layout that cannot show the grouping moves to one it can.
      const adjusted = settle(draft ?? base, next)
      setLocalDraft(sameDefinition(adjusted, base) ? null : adjusted)
      savePrefs({ ...prefs, layout: next })
      setParams((current) => {
        const params = paramsWithDraft(current, adjusted, base)
        params.delete('layout')
        return params
      }, { replace: true })
    },
    [base, draft, kind, prefs, savePrefs, setParams, settle],
  )

  /** Drops the unsaved filter, grouping and sorting, and the person's own display for this View. */
  const reset = useCallback(() => {
    setLocalDraft(null)
    savePrefs({})
    setParams((current) => {
      const params = paramsWithDraft(current, base, base)
      params.delete('layout')
      return params
    }, { replace: true })
  }, [base, savePrefs, setParams])

  /** Only the display goes back (to the View's own saved display, or the product's default); the filter stays. */
  const resetDisplay = useCallback(() => savePrefs({}), [savePrefs])

  const select = useCallback(
    (id: string | null) => {
      writeLastView(key, id)
      setLocalDraft(null)
      setParams((current) => {
        const next = paramsWithDraft(current, base, base)
        next.delete('layout')
        if (id) next.set('v', id)
        else next.delete('v')
        return next
      })
    },
    [base, key, setParams],
  )

  const reload = useCallback(() => queryClient.invalidateQueries({ queryKey: viewsQueryKey(target) }), [queryClient, target])

  async function saveChanges(): Promise<ViewSaveError> {
    if (!active) return 'generic'
    try {
      // What is saved is what the View shows. The person's own layout, density and columns are not written into it:
      // the View keeps the display it already has (including a List layout it was saved with).
      const keep = active.definition.display
      const shared: ViewDefinition = { ...settle(draft ?? base, layoutOf(active.layout, kind)), display: { subtasks: definition.display.subtasks, compact: keep.compact, columns: keep.columns } }
      const saved = await api.updateProjectView(active.id, { expectedVersion: active.version, layout: active.layout ?? baseLayout, definition: shared })
      await reload()
      setLocalDraft(null)
      setParams((current) => {
        const params = paramsWithDraft(current, saved.definition, saved.definition)
        params.delete('layout')
        return params
      }, { replace: true })
      return null
    } catch (cause) {
      await reload()
      return viewError(cause)
    }
  }

  async function saveAs(name: string, scope: 'PERSONAL' | 'PROJECT'): Promise<ViewSaveError> {
    // A new View starts without a saved density or columns; the person's own display carries over on this device only.
    const newViewDefinition: ViewDefinition = { ...definition, display: { subtasks: definition.display.subtasks, compact: false, columns: [] } }
    const idempotencyKey = keyFor({ target, name, scope, layout, newViewDefinition })
    try {
      const created =
        target.kind === 'PROJECT'
          ? await api.createProjectView(target.projectId, { name, scope, layout, definition: newViewDefinition }, idempotencyKey)
          : await api.createWideView(
              target.workspaceId,
              { targetKind: target.kind, teamId: target.kind === 'TEAM' ? target.teamId : undefined, name, layout, definition: newViewDefinition },
              idempotencyKey,
            )
      forget()
      await reload()
      writePrefs(prefsKey(userId, key, created.id), prefs)
      writeLastView(key, created.id)
      setLocalDraft(null)
      setParams((current) => {
        const next = paramsWithDraft(current, created.definition, created.definition)
        next.delete('layout')
        next.set('v', created.id)
        return next
      })
      return null
    } catch (cause) {
      if (noAnswer(cause)) await reload()
      return viewError(cause)
    }
  }

  async function rename(name: string): Promise<ViewSaveError> {
    if (!active) return 'generic'
    try {
      await api.updateProjectView(active.id, { expectedVersion: active.version, name })
      await reload()
      return null
    } catch (cause) {
      await reload()
      return viewError(cause)
    }
  }

  async function remove(): Promise<ViewSaveError> {
    if (!active) return 'generic'
    try {
      await api.deleteProjectView(active.id, active.version)
      await reload()
      select(null)
      return null
    } catch (cause) {
      await reload()
      return viewError(cause)
    }
  }

  return { views: viewList, loaded: views.isSuccess, active, layout, density, definition, dirty, labelGroups: labelGroups ?? [], labelGroupGone, dismissLabelGroupGone, hasOwnDisplay: hasPrefs(prefs), resetDisplay, setDefinition, setLayout, reset, select, saveChanges, saveAs, rename, remove }
}
