import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { queryKeys } from '../../queryKeys'
import { carryTyped, holdsDerived, recallDocSource, withDerived, withoutDerived } from './fromDoc'
import type { DocSource } from './panelParam'

type Text = { title: string; descriptionMd: string }

/** What the server said about the target: wider than the Doc, not checkable, or the Doc is no longer readable. */
export type SourceState = 'checking' | 'safe' | 'wider' | 'unknown' | 'gone'

/**
 * The derived part of a Ticket made from a Doc (title, quote, link) and whether the target may carry it. It is put in
 * only once the server says the target is no wider than the Doc, and taken out again, exactly as it went in, when the
 * target is wider, cannot be checked, or the Doc cannot be read any more. What the person typed is never touched.
 */
export function useDocDerived<T extends Text>({
  source,
  projectId,
  form,
  setForm,
  reseed,
  enabled,
}: {
  source: DocSource
  projectId: string
  form: T
  setForm: (update: (current: T) => T) => void
  /** The description editor takes its text from `form` only when it is started again. */
  reseed: () => void
  enabled: boolean
}) {
  const { docId, commentId, selKey } = source
  // The source's own keys decide; `source` itself is a new object on every render.
  const record = useMemo(() => (enabled ? recallDocSource({ docId, commentId, selKey }) : null), [enabled, docId, commentId, selKey])
  const check = useQuery({
    queryKey: queryKeys.docTicketSource(source.docId, projectId, source.commentId),
    queryFn: () => api.docTicketSource(source.docId, projectId, source.commentId),
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    enabled: record !== null,
  })
  const [refused, setRefused] = useState<'wider' | 'gone' | null>(null)
  let state: SourceState = 'checking'
  if (refused) state = refused
  else if (check.isSuccess) state = check.data.safe ? 'safe' : 'wider'
  else if (check.isError) state = isApiError(check.error) && check.error.status === 404 ? 'gone' : 'unknown'
  const derived = record?.derived ?? null
  const held = derived ? holdsDerived(form, derived) : false
  // The part goes in once for each answer of "safe"; a person who took it out by hand does not get it back unasked.
  const putIn = useRef(false)
  useEffect(() => {
    if (!derived) return
    if (state === 'safe' && !putIn.current) {
      putIn.current = true
      setForm((current) => withDerived(current, derived))
      reseed()
    } else if ((state === 'wider' || state === 'unknown' || state === 'gone') && holdsDerived(form, derived)) {
      setForm((current) => withoutDerived(current, derived))
      reseed()
    }
    // `form` is read for the take-out only; the answer is what triggers this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, derived])
  const retake = useCallback(() => {
    if (!derived) return
    setForm((current) => withDerived(current, derived))
    reseed()
  }, [derived, setForm, reseed])
  return {
    record,
    state: record ? state : null,
    /** True while the form holds the derived part; the server is told where it came from only then. */
    held,
    derivedFrom: record && held ? { docId: record.docId, commentId: record.commentId } : undefined,
    retake: state === 'safe' && !held ? retake : null,
    recheck: () => { setRefused(null); void check.refetch() },
    refuse: (kind: 'wider' | 'gone') => setRefused(kind),
  }
}

/** The line above the form of a Ticket made from a Doc: where it comes from, the Project it goes to, and what was left out and why. */
export function DocSourceBar({
  source,
  projectId,
  state,
  onRetake,
  onRecheck,
  typed,
  beforeSwitch,
  sourceTitle,
}: {
  source: DocSource
  projectId: string
  state: SourceState | null
  onRetake: (() => void) | null
  onRecheck: () => void
  /** What the person typed, without the derived part: carried to the form of the Project that is chosen. */
  typed: () => Text
  beforeSwitch: () => void
  /** The Doc's title, shown as the source only while the form holds text taken from it. */
  sourceTitle: string | null
}) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const navigate = useNavigate()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const projects = (space.data?.projects ?? []).filter((project) => project.participating !== false)
  const [announce, setAnnounce] = useState('')
  const note = state === 'wider' ? t('work.create.fromDoc.wider') : state === 'unknown' ? t('work.create.fromDoc.unknown') : state === 'gone' ? t('work.create.fromDoc.gone') : ''
  useEffect(() => { setAnnounce(note) }, [note])
  return (
    <div className="create-doc-source">
      <p className="create-for" role="note">{source.commentId ? t('work.create.fromDocComment') : t('work.create.fromDoc')}</p>
      <label className="field">
        <span>{t('work.create.target')}</span>
        <select
          value={projectId}
          onChange={(event) => {
            const next = event.target.value
            if (!next || next === projectId) return
            carryTyped(source.selKey, typed())
            beforeSwitch()
            const params = new URLSearchParams(window.location.search)
            params.set('newProject', next)
            params.delete('newChannel')
            void navigate(`${window.location.pathname}?${params.toString()}`, { replace: true })
          }}
        >
          {projects.some((project) => project.id === projectId) ? null : <option value={projectId}>—</option>}
          {projects.map((project) => (
            <option key={project.id} value={project.id} disabled={project.canEdit === false}>{project.canEdit === false ? t('work.create.viewOnlyProject', { name: project.name }) : project.name}</option>
          ))}
        </select>
      </label>
      {sourceTitle ? (
        <div className="create-source" role="note">
          <strong>{t('work.create.fromDoc.source', { title: sourceTitle, part: source.commentId ? t('work.create.fromDoc.partComment') : t('work.create.fromDoc.partBody') })}</strong>
          <small>{t('work.create.fromDoc.unchanged')}</small>
        </div>
      ) : null}
      {state === 'checking' ? <p className="hint" role="status">{t('work.create.fromDoc.checking')}</p> : null}
      {announce ? <p className="board-error" role="alert">{announce}</p> : null}
      {state === 'unknown' ? <button type="button" className="link-button" onClick={onRecheck}>{t('work.panel.retry')}</button> : null}
      {onRetake ? <button type="button" className="link-button" onClick={onRetake}>{t('work.create.fromDoc.retake')}</button> : null}
    </div>
  )
}
