import { useCallback, useDeferredValue, useState, type ReactNode } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocPage, DocTrash } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog } from '../../design/ui'
import { notify } from '../../design/notices'
import { formatMessageTime, projectLabel } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { readAgain } from '../../data/readAgain'
import { queryKeys } from '../../data/queryKeys'
import { useReauth } from '../identity'
import { QueryError } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

/** The page a restore or an erase is about. The title is only for the words around it; the id is what is sent. */
export type TrashTarget = { id: string; title: string }
/** A restore also needs the page's Project, to name the top level it can go back to. */
export type RestoreTarget = TrashTarget & { projectId: string | null }

/**
 * The top level of a page's Project, by the Project's name; of the pages in none, as everywhere else. Null only while
 * the Projects are read: a Project that is not among them, or a read that failed, leaves the place on offer unnamed.
 */
function useTopPlace(workspaceId: string, projectId: string | null): string | null {
  const { t } = useI18n()
  const space = useQuery({ ...queries.space(workspaceId), enabled: projectId !== null })
  const projects = space.data?.projects ?? []
  const project = projects.find((item) => item.id === projectId)
  if (projectId !== null && !project) return space.isPending ? null : t('docs.trash.pick.topUnnamed')
  return t('docs.trash.pick.top', { place: project ? projectLabel(project, projects) : t('docs.home.projects.none') })
}

/** More rows than this and the picker shows its search box above them. */
const SEARCH_FROM = 12

type RestoreState =
  | { kind: 'idle' }
  | { kind: 'busy'; target: RestoreTarget }
  | { kind: 'pick'; target: RestoreTarget; error: string | null }
  | { kind: 'noPlace'; target: RestoreTarget }

/**
 * Restoring a page from the trash, as one flow for every place that lists or shows a page in the trash (the page itself,
 * the Docs trash, a unified trash manager). `restore(page)` puts it back where it was; when that place cannot take it
 * the person chooses one in a picker, and when there is no place at all they are told so. A refusal is said in words
 * and never leaves the page half restored: the server changes nothing unless it answers success.
 *
 * `opened` is called with the page's id by the "Open document" action of the success notice.
 */
/** `restored` hears of a restore that went through before the lists are read again (a list can tell it from another person's). */
export function useRestoreDoc(workspaceId: string, opened?: (docId: string) => void, restored?: (docId: string) => void): { restore: (target: RestoreTarget) => void; busy: boolean; dialogs: ReactNode } {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [state, setState] = useState<RestoreState>({ kind: 'idle' })

  const refresh = useCallback(
    (docId: string) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
      void readAgain(queryClient, queryKeys.all.docTrash(workspaceId))
      void queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) })
    },
    [queryClient, workspaceId],
  )

  const run = useCallback(
    async (target: RestoreTarget, place?: { parentId: string | null }) => {
      setState({ kind: 'busy', target })
      try {
        await api.restoreDoc(target.id, place)
        restored?.(target.id)
        refresh(target.id)
        setState({ kind: 'idle' })
        notify({ kind: 'success', message: t('docs.trash.restored'), ...(opened ? { action: { label: t('docs.trash.open'), run: () => opened(target.id) } } : {}) })
      } catch (error) {
        const code = isApiError(error) ? error.code : null
        if (code === 'restore_place_required') {
          setState({ kind: 'pick', target, error: null })
          return
        }
        if (code === 'no_restore_place') {
          setState({ kind: 'noPlace', target })
          return
        }
        // A choice that failed for a passing reason stays open to be tried again; anything else ends the flow with its reason.
        const status = isApiError(error) ? error.status : 0
        if (place !== undefined && status !== 403 && status !== 404 && code !== 'not_trashed' && code !== 'project_archived' && code !== 'project_trashed' && code !== 'no_restore_place') {
          setState({ kind: 'pick', target, error: t('docs.trash.restoreFailed') })
          return
        }
        setState({ kind: 'idle' })
        refresh(target.id)
        notify({ kind: code === 'not_trashed' ? 'info' : 'error', message: restoreFailure(error, t) })
      }
    },
    [opened, refresh, restored, t],
  )

  const close = () => setState({ kind: 'idle' })
  const target = state.kind === 'idle' ? null : state.target
  const dialogs = (
    <>
      <p className="visually-hidden" role="status">{state.kind === 'busy' ? t('docs.trash.restoring') : ''}</p>
      <PlacePicker
        workspaceId={workspaceId}
        target={state.kind === 'pick' ? state.target : null}
        error={state.kind === 'pick' ? state.error : null}
        onPick={(parentId) => target && void run(target, { parentId })}
        onClose={close}
      />
      <Dialog open={state.kind === 'noPlace'} title={t('docs.trash.noPlace.title')} onClose={close}>
        <p role="alert">{t('docs.trash.noPlace.body')}</p>
        <div className="dialog-actions">
          <Button data-autofocus onClick={close}>{t('docs.trash.close')}</Button>
        </div>
      </Dialog>
    </>
  )
  return { restore: (page) => void run(page), busy: state.kind === 'busy', dialogs }
}

/** What a failed restore says. */
function restoreFailure(error: unknown, t: ReturnType<typeof useI18n>['t']): string {
  if (isApiError(error)) {
    if (error.code === 'not_trashed') return t('docs.trash.alreadyRestored')
    if (error.code === 'project_archived') return t('docs.trash.projectArchived')
    if (error.code === 'project_trashed') return t('docs.trash.projectTrashed')
    if (error.status === 404) return t('docs.trash.erased')
    if (error.status === 403) return t('docs.trash.restoreForbidden')
  }
  return t(noAnswer(error) ? 'lost.done' : 'docs.trash.restoreFailed')
}

/** "Where to restore it": the places the person may use, the top of the tree first. Nothing is chosen until the person chooses. */
function PlacePicker({ workspaceId, target, error, onPick, onClose }: { workspaceId: string; target: RestoreTarget | null; error: string | null; onPick: (parentId: string | null) => void; onClose: () => void }) {
  const { t } = useI18n()
  const top = useTopPlace(workspaceId, target?.projectId ?? null)
  const [search, setSearch] = useState('')
  const [chosen, setChosen] = useState<string | null | undefined>(undefined)
  const q = useDeferredValue(search.trim())
  const places = useQuery({ ...queries.docRestorePlaces(target?.id ?? '', q), enabled: target !== null, placeholderData: keepPreviousData, retry: false })
  const items = places.data?.items ?? []
  const showSearch = q !== '' || search !== '' || items.length > SEARCH_FROM
  const finish = () => {
    setSearch('')
    setChosen(undefined)
    onClose()
  }
  return (
    <Dialog open={target !== null} title={t('docs.trash.pick.title')} onClose={finish}>
      <p>{t('docs.trash.pick.lead')}</p>
      {showSearch ? (
        <input
          type="search"
          aria-label={t('docs.trash.pick.search')}
          placeholder={t('docs.trash.pick.search')}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      ) : null}
      {places.isPending ? <p role="status">{t('docs.trash.pick.loading')}</p> : null}
      {places.isError ? <QueryError query={places} message={t('docs.trash.pick.failed')} compact /> : null}
      {places.data ? (
        <div role="radiogroup" aria-label={t('docs.trash.pick.title')} className="doc-places">
          {places.data.top && top ? (
            <label className="doc-place">
              <input type="radio" name="doc-place" checked={chosen === null} onChange={() => setChosen(null)} />
              <span>{top}</span>
            </label>
          ) : null}
          {items.map((item) => (
            <label key={item.id} className="doc-place">
              <input type="radio" name="doc-place" checked={chosen === item.id} onChange={() => setChosen(item.id)} />
              <span>{item.title || t('docs.untitled')}</span>
            </label>
          ))}
          {!places.data.top && items.length === 0 ? <p className="hint">{t('docs.trash.pick.empty')}</p> : null}
          {places.data.truncated ? <p className="hint">{t('docs.trash.pick.more')}</p> : null}
        </div>
      ) : null}
      <div className="dialog-actions">
        {error ? <p role="alert" className="form-error">{error}</p> : null}
        <Button variant="secondary" data-autofocus onClick={finish}>{t('docs.cancel')}</Button>
        <Button disabled={chosen === undefined} onClick={() => chosen !== undefined && onPick(chosen)}>{t('docs.trash.restore')}</Button>
      </div>
    </Dialog>
  )
}

type PurgeState = { target: TrashTarget; busy: boolean; error: string | null } | null

/**
 * Erasing a page in the trash for good. The first step says what goes and what stays; the second is the password
 * (`useReauth`) when the last sign-in is not recent. Nothing is erased until the server has answered success, and a
 * failure says that nothing was erased. `erased` is called with the page's id after it is gone (leave the page).
 */
export function usePurgeDoc(workspaceId: string, erased?: (docId: string) => void): { purge: (target: TrashTarget) => void; dialogs: ReactNode } {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [state, setState] = useState<PurgeState>(null)
  const reauth = useReauth({ lead: t('docs.trash.purge.reauthLead') })
  const target = state?.target ?? null
  const preview = useQuery({ ...queries.docPurgePreview(target?.id ?? ''), enabled: target !== null, retry: false })

  async function confirm() {
    if (!state || state.busy) return
    const { target } = state
    setState({ ...state, busy: true, error: null })
    try {
      const done = await reauth.run(() => api.purgeDoc(target.id))
      if (!done) {
        // The person did not confirm their password: nothing happened.
        setState({ target, busy: false, error: null })
        return
      }
      setState(null)
      void queryClient.invalidateQueries({ queryKey: queryKeys.doc(target.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
      void readAgain(queryClient, queryKeys.all.docTrash(workspaceId))
      notify({ kind: 'success', message: t('docs.trash.purge.done') })
      erased?.(target.id)
    } catch (error) {
      if (isApiError(error) && error.status === 404) {
        setState(null)
        void readAgain(queryClient, queryKeys.all.docTrash(workspaceId))
        notify({ kind: 'info', message: t('docs.trash.erased') })
        return
      }
      const forbidden = isApiError(error) && error.status === 403
      setState({ target, busy: false, error: forbidden ? t('docs.trash.purge.forbidden') : t(noAnswer(error) ? 'lost.done' : 'docs.trash.purge.failed') })
    }
  }

  const info = preview.data
  const dialogs = (
    <>
      <Dialog open={state !== null} title={t('docs.trash.purge.title')} onClose={() => { if (!state?.busy) setState(null) }}>
        <p className="confirm-body">{t('docs.trash.purge.lead', { title: target?.title || t('docs.untitled') })}</p>
        {preview.isPending && target ? <p role="status">{t('docs.trash.purge.checking')}</p> : null}
        {preview.isError ? <QueryError query={preview} message={t('docs.trash.purge.checkFailed')} compact /> : null}
        {info ? (
          <div className="doc-purge-scope">
            <section aria-label={t('docs.trash.purge.erasedHead')}>
              <h3>{t('docs.trash.purge.erasedHead')}</h3>
              <ul>
                <li>{t('docs.trash.purge.erasedBody')}</li>
                {info.versions > 0 ? <li>{t('docs.trash.purge.erasedVersions', { count: info.versions })}</li> : null}
                {info.comments > 0 ? <li>{t('docs.trash.purge.erasedComments', { count: info.comments })}</li> : null}
                {info.filesErased > 0 ? <li>{t('docs.trash.purge.erasedFiles', { count: info.filesErased })}</li> : null}
              </ul>
            </section>
            <section aria-label={t('docs.trash.purge.keptHead')}>
              <h3>{t('docs.trash.purge.keptHead')}</h3>
              <ul>
                <li>{t('docs.trash.purge.keptOthers')}</li>
                {info.filesKept > 0 ? <li>{t('docs.trash.purge.keptFiles', { count: info.filesKept })}</li> : null}
                {info.trashedBelow > 0 ? <li>{t('docs.trash.purge.keptBelow', { count: info.trashedBelow })}</li> : null}
                {info.hiddenBelow ? <li>{t('docs.trash.purge.keptHidden')}</li> : null}
              </ul>
            </section>
          </div>
        ) : null}
        {state?.busy ? <p role="status">{t('docs.trash.purging')}</p> : null}
        <div className="dialog-actions">
          {state?.error ? <p role="alert" className="form-error">{state.error}</p> : null}
          <Button variant="secondary" data-autofocus disabled={state?.busy} onClick={() => setState(null)}>{t('docs.cancel')}</Button>
          <Button variant="danger" disabled={!info || state?.busy} onClick={() => void confirm()}>{t('docs.trash.purge.confirm')}</Button>
        </div>
      </Dialog>
      {reauth.dialog}
    </>
  )
  return { purge: (page) => setState({ target: page, busy: false, error: null }), dialogs }
}

/**
 * What a page in the trash shows above its text: that it is read-only, who moved it and when, where a restore puts it,
 * and what the person may do. Docs in the trash are never removed on their own, and the line says so.
 */
export function TrashBanner({
  page,
  trash,
  busy,
  onRestore,
  onPurge,
}: {
  page: DocPage
  trash: DocTrash
  busy: boolean
  onRestore: () => void
  onPurge: () => void
}) {
  const { t, locale } = useI18n()
  const who = trash.trashedBy?.name
  const when = formatMessageTime(trash.trashedAt, locale)
  // Where a restore goes, only said for a place the person may see; a page that needs a place says that instead.
  const top = useTopPlace(page.workspaceId, page.projectId)
  const where = trash.restoreTo ? (trash.restoreTo.parentId === null ? top : trash.restoreTo.title || t('docs.untitled')) : null
  return (
    <div className="doc-banner doc-trash-banner" role="status" data-doc-trash={page.id}>
      <p>
        <strong>{t('docs.trash.banner')}</strong>
        {' '}
        {who ? t('docs.trash.movedBy', { name: who, time: when }) : t('docs.trash.movedAt', { time: when })}
      </p>
      <p className="hint">{t('docs.trash.noAuto')}</p>
      {trash.canRestore && where ? <p className="hint">{t('docs.trash.restoreTo', { where })}</p> : null}
      {trash.canRestore && trash.needsPlace ? <p className="hint">{t('docs.trash.needsPlace')}</p> : null}
      {trash.restoreBlocked === 'project_archived' ? <p className="hint">{t('docs.trash.projectArchived')}</p> : null}
      {trash.restoreBlocked === 'project_trashed' ? <p className="hint">{t('docs.trash.projectTrashed')}</p> : null}
      {!trash.canRestore && trash.restoreBlocked === null && !trash.canPurge ? <p className="hint">{t('docs.trash.restoreForbidden')}</p> : null}
      {trash.canRestore || trash.canPurge ? (
        <div className="doc-banner-actions">
          {trash.canRestore ? <Button disabled={busy} onClick={onRestore}>{busy ? t('docs.trash.restoring') : t('docs.trash.restore')}</Button> : null}
          {trash.canPurge ? <Button variant="danger" disabled={busy} onClick={onPurge}>{t('docs.trash.purge.open')}</Button> : null}
        </div>
      ) : null}
    </div>
  )
}
