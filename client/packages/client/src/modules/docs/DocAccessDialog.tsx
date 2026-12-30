import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocAccessRole, DocPage } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog, Select } from '../../design/ui'
import { ShareScopePicker, type ShareScope } from './ShareScopePicker'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { useScopeLabel } from './useScopeLabel'
import { refreshOwn } from '../../data/ownWrites'
import { CloseIcon } from '../../design/icons'
import { QueryError, failedOf } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

type Row = { userId: string; name: string; role: DocAccessRole }

/** A page's sharing: who it is shared with and the people invited by name. */
type Sharing = { scope: ShareScope; rows: Row[] }

/** The same share and the same people in the same roles; neither names nor the order of a list count. */
function sameSharing(a: Sharing, b: Sharing): boolean {
  const roles = (rows: Row[]) => rows.map((r) => `${r.userId}:${r.role}`).sort().join()
  return a.scope.visibility === b.scope.visibility && a.scope.projectId === b.scope.projectId && a.scope.teamId === b.scope.teamId && roles(a.rows) === roles(b.rows)
}

const sharingBody = ({ scope, rows }: Sharing) => ({
  visibility: scope.visibility,
  scopeProjectId: scope.projectId,
  scopeTeamId: scope.teamId,
  participants: rows.map((r) => ({ userId: r.userId, role: r.role })),
})

/**
 * Who can read and edit a page . WORKSPACE: every member. PROJECT: the Project's people (only
 * those also in the chosen Team, when one is chosen). RESTRICTED: the people invited by name and nobody else,
 * not even Workspace admins. People outside the scope can be invited by name in every case. A change takes
 * effect at once, including for people who have it open.
 */
export function DocAccessDialog({ open, page, workspaceId, onClose }: { open: boolean; page: DocPage; workspaceId: string; onClose: () => void }) {
  const { t } = useI18n()
  return (
    <Dialog open={open} title={t('docs.access.title')} onClose={onClose} presentation="full">
      {/* Made anew at every opening: what was being edited is gone with the dialog, and the sharing is read again. */}
      {open ? <AccessForm key={page.id} page={page} workspaceId={workspaceId} onClose={onClose} /> : null}
    </Dialog>
  )
}

function AccessForm({ page, workspaceId, onClose }: { page: DocPage; workspaceId: string; onClose: () => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const doc = useQuery({ ...queries.doc(page.id), refetchOnMount: 'always' })
  const participants = useQuery({ ...queries.docParticipants(page.id), refetchOnMount: 'always' })
  // What the server says now, once it has answered to this opening: a cached answer is not what a save may be built on.
  const read = doc.isFetchedAfterMount && participants.isFetchedAfterMount && !doc.isError && !participants.isError
  const current = useMemo<Sharing | null>(
    () =>
      read && doc.data && participants.data
        ? {
            scope: { visibility: doc.data.visibility, projectId: doc.data.scopeProjectId, teamId: doc.data.scopeTeamId },
            rows: participants.data.map((p) => ({ userId: p.userId, name: p.name, role: p.role })),
          }
        : null,
    [read, doc.data, participants.data],
  )
  // `base` is what the person was shown and edits from; it is what the save says was read.
  const [view, setView] = useState<(Sharing & { base: Sharing }) | null>(null)
  const [changedElsewhere, setChangedElsewhere] = useState(false)
  const [text, setText] = useState('')
  const [found, setFound] = useState<Array<{ id: string; name: string }>>([])
  const [error, setError] = useState<string | null>(null)
  const saving = useMutation({
    mutationFn: (next: Sharing & { base: Sharing }) => api.setDocAccess(page.id, sharingBody(next), sharingBody(next.base)),
    onMutate: () => {
      setError(null)
      setChangedElsewhere(false)
    },
    onSuccess: async () => {
      await refreshOwn(queryClient, [queryKeys.doc(page.id), queryKeys.docParticipants(page.id), queryKeys.all.docTree(workspaceId)])
      onClose()
    },
    onError: async (failure) => {
      const code = isApiError(failure) ? failure.code : ''
      if (code !== 'version_conflict') {
        setError(code === 'doc_manager_required' ? t('docs.access.managerRequired') : t(noAnswer(failure) ? 'lost.save' : 'docs.access.error'))
        return
      }
      // Somebody else changed it first. Their sharing replaces what was being edited: laid over it, an edit of a
      // person they removed would put that person back.
      await Promise.all([doc.refetch(), participants.refetch()])
      setView(null)
      setChangedElsewhere(true)
    },
  })
  const busy = saving.isPending

  // Takes over what was read, at first and whenever it changes under the open dialog. Not while this person's own save
  // is under way: what it changes is read back before the dialog closes.
  useEffect(() => {
    if (!current || busy) return
    if (view && sameSharing(view.base, current)) return
    if (view) setChangedElsewhere(true)
    setView({ ...current, base: current })
  }, [current, view, busy])

  const manage = (doc.data ?? page).rights.manage
  const shown: ShareScope = view?.scope ?? { visibility: page.visibility, projectId: page.scopeProjectId, teamId: page.scopeTeamId }
  const initial = view?.base.scope ?? shown
  // The names and roles held here go from the screen with the list they came from, as when its read is refused.
  const rows = participants.data ? (view?.rows ?? []) : []
  const setScope = (scope: ShareScope) => setView((v) => (v ? { ...v, scope } : v))
  const setRows = (change: (current: Row[]) => Row[]) => setView((v) => (v ? { ...v, rows: change(v.rows) } : v))
  const nowLabel = useScopeLabel(workspaceId, initial)
  const nextLabel = useScopeLabel(workspaceId, shown)
  const scopeChanged = shown.visibility !== initial.visibility || shown.projectId !== initial.projectId || shown.teamId !== initial.teamId
  const failed = doc.isError || participants.isError

  function save() {
    if (!view) return
    if (sameSharing(view, view.base)) onClose()
    else saving.mutate(view)
  }

  async function search(query: string) {
    setText(query)
    if (!query.trim()) {
      setFound([])
      return
    }
    const result = await api.searchDirectory(workspaceId, { q: query, types: 'person', limit: 6 })
    setFound(
      result.results
        .flatMap((hit) => (hit.type === 'person' && hit.person ? [{ id: hit.person.id, name: hit.person.displayName }] : []))
        .filter((p) => !rows.some((r) => r.userId === p.id)),
    )
  }

  return (
    <>
      {changedElsewhere && !busy ? <p className="hint" role="status">{t('docs.access.changedElsewhere')}</p> : null}
      <ShareScopePicker workspaceId={workspaceId} name="doc-visibility" value={shown} onChange={setScope} disabled={!view || !manage || busy} suggestedProjectId={page.projectId} />
      {scopeChanged ? <p className="share-scope-change" role="status">{t('docs.access.change', { from: nowLabel, to: nextLabel })}</p> : null}
      <fieldset disabled={!view || !manage || busy} className="doc-access">
        <h3>{t('docs.access.people')}</h3>
        <p className="hint">{t('docs.access.peopleHint')}</p>
        {!view && !failed ? <p className="hint" role="status">{t('loading')}</p> : null}
        <ul className="doc-access-list">
          {rows.map((row) => (
            <li key={row.userId}>
              <span>{row.name}</span>
              <Select
                aria-label={`${row.name}: ${t('docs.access.role')}`}
                value={row.role}
                onChange={(event) => setRows((current) => current.map((r) => (r.userId === row.userId ? { ...r, role: event.target.value as DocAccessRole } : r)))}
              >
                <option value="MANAGER">{t('docs.access.manager')}</option>
                <option value="EDITOR">{t('docs.access.editor')}</option>
                <option value="VIEWER">{t('docs.access.viewer')}</option>
              </Select>
              <button type="button" className="icon-button" aria-label={`${t('docs.delete')}: ${row.name}`} onClick={() => setRows((current) => current.filter((r) => r.userId !== row.userId))}><CloseIcon /></button>
            </li>
          ))}
        </ul>
        {manage ? (
          <>
            <input type="search" aria-label={t('docs.access.add')} placeholder={t('docs.access.add')} value={text} onChange={(event) => void search(event.target.value)} />
            <ul className="doc-access-list">
              {found.map((person) => (
                <li key={person.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setRows((current) => [...current, { userId: person.id, name: person.name, role: 'EDITOR' }])
                      setFound([])
                      setText('')
                    }}
                  >
                    + {person.name}
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="hint">{t('docs.access.readOnly')}</p>
        )}
      </fieldset>
      {failed ? <QueryError query={failedOf(doc, participants)!} message={t('docs.access.loadFailed')} compact /> : null}
      <div className="dialog-actions">
        {error ? <p className="board-error" role="alert">{error}</p> : null}
        <Button variant="ghost" onClick={onClose}>{t('docs.dismiss')}</Button>
        {manage ? <Button onClick={save} disabled={!view || !participants.data || !read || busy}>{t('docs.access.save')}</Button> : null}
      </div>
    </>
  )
}
