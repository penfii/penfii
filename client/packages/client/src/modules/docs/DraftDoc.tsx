import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../../api'
import { newIdempotencyKey } from '@penfii/api-client'
import { Button, Dialog, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { useSession } from '../identity/useSession'
import { queryKeys } from '../../queryKeys'
import { UnsavedBlocker } from '../../ui/UnsavedBlocker'
import { ShareScopePicker, startScope, type ShareScope } from './ShareScopePicker'
import { DocPlaceField, useDocPlace } from './DocPlaceField'
import { useScopeLabel } from './useScopeLabel'
import { discardNewDocDraft, legacyDraftText, oldNewDocKey, readNewDocDraft, settleNewDocDraft, writeNewDocDraft, type NewDocAttempt } from './newDocDraft'
import { useDocTree } from './useDocs'
import { CountedInput } from '../../ui/countedInput'
import { DOC_TITLE_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../markdown-editor/shortCount'

const DocEditor = lazy(() => import('./DocEditor'))


/**
 * A new page is edited before it exists. The first save asks who it is shared with, then creates it.
 * One draft per person, workspace and tab stays in this browser until save, discard, or logout.
 * Files wait until the page exists. An edit of a page that is already saved is not kept here.
 */
export function DraftDoc({
  workspaceId,
  projectId = null,
  parentId = null,
  onCreated,
  onDiscard,
}: {
  workspaceId: string
  projectId?: string | null
  parentId?: string | null
  onCreated: (id: string) => void
  onDiscard: () => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const session = useSession()
  const userId = session.data?.id
  const [ready, setReady] = useState(false)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [legacy, setLegacy] = useState<ReturnType<typeof readNewDocDraft> & { v: 1 } | null>(null)
  const [stored, setStored] = useState(true)
  const [conversion, setConversion] = useState<'pending' | 'failed' | null>(null)
  const [conversionTry, setConversionTry] = useState(0)
  const [askScope, setAskScope] = useState(false)
  const [scope, setScope] = useState<ShareScope>(() => startScope(projectId))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  /** A page an earlier save already made that this one could not be applied to without overwriting or re-sharing it. */
  const [earlier, setEarlier] = useState<string | null>(null)
  const [legacyAttempt, setLegacyAttempt] = useState(false)
  const busyNow = useRef(false)
  /** The request last sent to make this page and its key, kept (also in this browser) until it is answered. */
  const attempt = useRef<NewDocAttempt | null>(null)
  /** The draft was moved from the keys of v0.7.1, whose tab may still be open. */
  const [oldFormat, setOldFormat] = useState(false)
  const [oldTabWrites, setOldTabWrites] = useState(false)
  const { confirm, dialog: confirmDialog } = useConfirm()
  const shared = useScopeLabel(workspaceId, scope)
  const tree = useDocTree(workspaceId, projectId)
  /** The question about sharing opens with the place's sharing chosen (M42); the person may still change it. */
  // The place, as in the new-page dialog: chosen here when the draft was opened from neither a Project nor a page.
  const place = useDocPlace(workspaceId, { projectId, underParent: parentId !== null }, true)
  const openShareQuestion = () => {
    const start = startScope(projectId, parentId ? tree.data?.find((node) => node.id === parentId) : null)
    setScope(start)
    place.reset(start)
    setAskScope(true)
  }
  const changeScope = (next: ShareScope) => {
    setScope(next)
    place.propose(next)
  }

  useEffect(() => {
    if (!userId) return
    const saved = readNewDocDraft(userId, workspaceId)
    setTitle(saved?.title ?? '')
    setLegacy(saved?.v === 1 ? saved : null)
    setBody(saved?.v === 2 ? saved.markdown : '')
    attempt.current = saved?.attempt ?? null
    setOldFormat(saved?.oldFormat === true)
    setReady(true)
  }, [userId, workspaceId])

  // A write to the old key after its draft was moved here: a tab of the earlier version is writing the same document.
  useEffect(() => {
    if (!userId || !oldFormat) return
    const key = oldNewDocKey(userId, workspaceId)
    const heard = (event: StorageEvent) => {
      if (event.key === key && event.newValue !== null) setOldTabWrites(true)
    }
    window.addEventListener('storage', heard)
    try {
      if (localStorage.getItem(key) !== null) setOldTabWrites(true)
    } catch {
      // A blocked storage holds no old draft.
    }
    return () => window.removeEventListener('storage', heard)
  }, [userId, workspaceId, oldFormat])

  useEffect(() => {
    if (!legacy || !userId) return
    let active = true
    setConversion('pending')
    void Promise.resolve().then(() => api.convertMarkdown('doc_v1', legacy.content, 'document')).then(({ markdown }) => {
      if (!active) return
      const current = readNewDocDraft(userId, workspaceId)
      if (current?.v !== 1 || JSON.stringify(current) !== JSON.stringify(legacy)) {
        setConversion('failed')
        return
      }
      const written = writeNewDocDraft(userId, workspaceId, { title: legacy.title, markdown, context: legacy.context, attempt: legacy.attempt, oldFormat: legacy.oldFormat })
      if (!written) { setConversion('failed'); return }
      setBody(markdown)
      setLegacy(null)
      setConversion(null)
    }).catch(() => {
      if (active) setConversion('failed')
    })
    return () => { active = false }
  }, [legacy, userId, workspaceId, conversionTry])

  function persist(nextTitle: string, markdown: string) {
    // The parent's sharing is kept with the place, so a later resume can tell when it changed (PFI-078 #9).
    const parentVisibility = parentId ? tree.data?.find((node) => node.id === parentId)?.visibility : undefined
    const context = { projectId, parentId, ...(parentVisibility ? { parentVisibility } : {}) }
    if (userId && !legacy) setStored(writeNewDocDraft(userId, workspaceId, { title: nextTitle, markdown, context, attempt: attempt.current, oldFormat }))
  }

  const dirty = title.trim().length > 0 || body !== ''
  useEffect(() => {
    if (!dirty || stored) return
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty, stored])

  async function discard() {
    if (busy) return
    if (oldFormat && !await confirm({ title: t('docs.draft.oldFormatDiscardTitle'), body: t('docs.draft.oldFormatDiscard'), confirmLabel: t('docs.draft.discard') })) return
    if (userId) await discardNewDocDraft(userId, workspaceId, { from: 'own', raw: '' })
    onDiscard()
  }

  async function create(separate = false) {
    const trimmed = title.trim()
    if (!trimmed || shortLength(trimmed) > DOC_TITLE_MAX || busyNow.current || legacy) return
    busyNow.current = true
    setBusy(true)
    setFailed(false)
    setEarlier(null)
    try {
      const request = {
        title: trimmed,
        parentId,
        // A sub-page takes its parent's Project on the server; only a top-level page names one. A place changed between
        // two tries is a different request: the comparison below then offers the earlier page instead of moving it.
        projectId: parentId ? null : place.projectId,
        visibility: scope.visibility,
        scopeProjectId: scope.projectId,
        scopeTeamId: scope.teamId,
        contentMd: body,
      }
      const sent = JSON.stringify(request)
      const before = separate ? null : attempt.current
      let page: { id: string }
      if (before && before.request !== sent) {
        // An earlier save may have made its page without its answer reaching us. Learn that first: the same key answers
        // the page it made (or makes it now), so this save never makes a second page for the same intent.
        const previous = JSON.parse(before.request) as typeof request & { content?: unknown }
        if ('content' in previous || !('contentMd' in previous)) {
          // Old body-writing keys can be cleared by the upgrade. Replaying this request could make a second page.
          setLegacyAttempt(true)
          return
        }
        const made = await api.createDoc(workspaceId, previous, before.key)
        const same = previous.parentId === request.parentId && previous.projectId === request.projectId
          && previous.visibility === request.visibility && previous.scopeProjectId === request.scopeProjectId
          && previous.scopeTeamId === request.scopeTeamId
        if (before.unverified || !same || made.createdRevisionNo === undefined || made.createdRevisionNo !== made.revisionNo) {
          // Keep the earlier intent until the person explicitly asks to create a separate page.
          setEarlier(made.id)
          return
        }
        await api.saveDoc(made.id, { expectedRevisionNo: made.revisionNo, title: trimmed, contentMd: body })
        page = made
      } else {
        // The page and its text are made by one request. Sending the same request again after a failure keeps its key.
        const next = before ?? { key: newIdempotencyKey(), request: sent }
        attempt.current = next
        // Kept with the text before it is sent: without storage it is only held while this screen is open.
        persist(title, body)
        page = await api.createDoc(workspaceId, request, next.key)
      }
      attempt.current = null
      if (userId) settleNewDocDraft(userId, workspaceId)
      // The new page is in the list before it opens, so it is there to see and to select.
      await queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
      setAskScope(false)
      onCreated(page.id)
    } catch {
      setFailed(true)
    } finally {
      busyNow.current = false
      setBusy(false)
    }
  }

  if (!ready) return <p className="hint" role="status">{t('loading')}</p>

  return (
    <div className="doc-page">
      <UnsavedBlocker kept active={dirty && !stored && !busy} />
      <header className="doc-draft-bar">
        <div>
          <strong>{t('docs.draft.badge')}</strong>
          <p className="hint">{stored ? t('docs.draft.hint') : t('docs.draft.hintMemory')}</p>
        </div>
        <div className="doc-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void discard()}>{t('docs.draft.discard')}</Button>
          <Button type="button" disabled={!title.trim() || shortLength(title) > DOC_TITLE_MAX || busy || legacy !== null} onClick={() => openShareQuestion()}>{t('docs.draft.save')}</Button>
        </div>
      </header>
      {oldTabWrites ? <p className="doc-banner is-warning" role="alert">{t('docs.draft.oldTabWriting')}</p> : null}
      {confirmDialog}
      <label className="field">
        <span>{t('docs.draft.title')}</span>
        <CountedInput value={title} limit={DOC_TITLE_MAX} aria-label={t('docs.draft.title')} placeholder={t('docs.draft.title')} readOnly={legacy !== null} onChange={(event) => { setTitle(event.target.value); persist(event.target.value, body) }} />
      </label>
      {legacy ? (
        <>
          <p className="hint" role="status">{t(conversion === 'pending' ? 'docs.draft.converting' : 'docs.draft.legacy')}</p>
          {conversion === 'failed' ? <Button variant="secondary" onClick={() => setConversionTry((count) => count + 1)}>{t('docs.save.retry')}</Button> : null}
          <textarea className="md-textarea doc-legacy-draft" aria-label={t('docs.body')} readOnly value={legacyDraftText(legacy.content)} />
        </>
      ) : (
        <Suspense fallback={<p className="hint">{t('loading')}</p>}>
          <DocEditor
            workspaceId={workspaceId}
            value={body}
            disabled={busy}
            onChange={(markdown) => { setBody(markdown); persist(title, markdown) }}
            onSubmit={() => { if (title.trim() && !busy) openShareQuestion() }}
          />
        </Suspense>
      )}
      <Dialog open={askScope} title={t('docs.draft.shareTitle')} onClose={() => setAskScope(false)}>
        <ShareScopePicker workspaceId={workspaceId} name="draft-scope" value={scope} onChange={changeScope} suggestedProjectId={projectId} placeBeside />
        <DocPlaceField state={place} />
        <p className="hint">{t('docs.draft.willShare', { scope: shared })}</p>
        {failed ? <p className="board-error" role="alert">{t('docs.new.error')}</p> : null}
        {legacyAttempt ? <p role="alert">{t('docs.draft.legacyAttempt')}</p> : null}
        {earlier ? (
          <p className="board-error" role="alert">
            {t('docs.draft.earlier')}{' '}
            <Button type="button" variant="ghost" onClick={() => { setAskScope(false); onCreated(earlier) }}>{t('docs.draft.openEarlier')}</Button>
          </p>
        ) : null}
        <div className="dialog-actions">
          <Button type="button" variant="ghost" onClick={() => setAskScope(false)}>{t('docs.draft.keep')}</Button>
          <Button type="button" disabled={busy} onClick={() => void create(earlier !== null || legacyAttempt)}>
            {t(earlier || legacyAttempt ? 'docs.draft.createSeparate' : 'docs.draft.create')}
          </Button>
        </div>
      </Dialog>
    </div>
  )
}
