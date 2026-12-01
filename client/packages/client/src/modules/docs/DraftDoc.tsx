import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { DocContent } from '@penfii/contracts'
import { api } from '../../api'
import { newIdempotencyKey } from '@penfii/api-client'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { useSession } from '../identity/useSession'
import { queryKeys } from '../../queryKeys'
import { UnsavedBlocker } from '../../ui/UnsavedBlocker'
import { ShareScopePicker, type ShareScope } from './ShareScopePicker'
import { useScopeLabel } from './useScopeLabel'
import { clearNewDocAttempt, clearNewDocDraft, draftContent, isBlankDraft, readNewDocAttempt, readNewDocDraft, writeNewDocAttempt, writeNewDocDraft } from './newDocDraft'
import type { EditorController } from './DocEditor'
import { useOpenReference } from './docContext'

const DocEditor = lazy(() => import('./DocEditor'))

const EMPTY: DocContent = { schema: 'penfii.doc', version: 1, blocks: [] }
const WORKSPACE: ShareScope = { visibility: 'WORKSPACE', projectId: null, teamId: null }

/**
 * A new page is edited before it exists. The first save asks who it is shared with, then creates it.
 * One draft per person and workspace stays in this browser until save, discard, or logout.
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
  const open = useOpenReference(workspaceId)
  const [ready, setReady] = useState(false)
  const [title, setTitle] = useState('')
  const [initial, setInitial] = useState<DocContent>(EMPTY)
  const [stored, setStored] = useState(true)
  const [askScope, setAskScope] = useState(false)
  const [scope, setScope] = useState<ShareScope>(WORKSPACE)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  /** A page an earlier save already made that this one could not be applied to without overwriting or re-sharing it. */
  const [earlier, setEarlier] = useState<string | null>(null)
  const controller = useRef<EditorController | null>(null)
  const body = useRef<DocContent>(EMPTY)
  /** The request last sent to make this page and its key, kept (also in this browser) until it is answered. */
  const attempt = useRef<{ request: string; key: string } | null>(null)
  const shared = useScopeLabel(workspaceId, scope)

  useEffect(() => {
    if (!userId) return
    const saved = readNewDocDraft(userId, workspaceId)
    const content = saved?.content ?? EMPTY
    setTitle(saved?.title ?? '')
    setInitial(content)
    body.current = content
    attempt.current = readNewDocAttempt(userId, workspaceId)
    setReady(true)
  }, [userId, workspaceId])

  useEffect(() => {
    if (!userId || !ready) return
    const handle = window.setTimeout(() => {
      setStored(writeNewDocDraft(userId, workspaceId, { title, content: body.current }))
    }, 200)
    return () => window.clearTimeout(handle)
  }, [title, initial, userId, workspaceId, ready])

  const onContentChange = useCallback((content: DocContent) => {
    body.current = content
    if (!userId) return
    setStored(writeNewDocDraft(userId, workspaceId, { title, content }))
  }, [title, userId, workspaceId])

  const dirty = title.trim().length > 0 || !isBlankDraft({ title: '', content: body.current })
  useEffect(() => {
    if (!dirty || stored) return
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty, stored])

  const onController = useCallback((next: EditorController | null) => {
    controller.current = next
  }, [])

  function discard() {
    if (busy) return
    if (userId) {
      clearNewDocAttempt(userId, workspaceId)
      clearNewDocDraft(userId, workspaceId)
    }
    onDiscard()
  }

  async function create(separate = false) {
    const trimmed = title.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setFailed(false)
    setEarlier(null)
    try {
      const content = controller.current?.getContent() ?? body.current
      const request = {
        title: trimmed,
        parentId,
        projectId,
        visibility: scope.visibility,
        scopeProjectId: scope.projectId,
        scopeTeamId: scope.teamId,
        ...(content && !isBlankDraft({ title: '', content }) ? { content } : {}),
      }
      const sent = JSON.stringify(request)
      const before = separate ? null : attempt.current
      let page: { id: string }
      if (before && before.request !== sent) {
        // An earlier save may have made its page without its answer reaching us. Learn that first: the same key answers
        // the page it made (or makes it now), so this save never makes a second page for the same intent.
        const previous = JSON.parse(before.request) as typeof request
        const made = await api.createDoc(workspaceId, previous, before.key)
        const same = previous.parentId === request.parentId && previous.projectId === request.projectId
          && previous.visibility === request.visibility && previous.scopeProjectId === request.scopeProjectId
          && previous.scopeTeamId === request.scopeTeamId
        if (!same || made.createdRevisionNo === undefined || made.createdRevisionNo !== made.revisionNo) {
          // Keep the earlier intent until the person explicitly asks to create a separate page.
          setEarlier(made.id)
          return
        }
        await api.saveDoc(made.id, { expectedRevisionNo: made.revisionNo, title: trimmed, content: draftContent(content ?? body.current) })
        page = made
      } else {
        // The page and its text are made by one request. Sending the same request again after a failure keeps its key.
        const next = before ?? { key: newIdempotencyKey(), request: sent }
        attempt.current = next
        if (userId) writeNewDocAttempt(userId, workspaceId, next)
        page = await api.createDoc(workspaceId, request, next.key)
      }
      attempt.current = null
      if (userId) {
        clearNewDocAttempt(userId, workspaceId)
        clearNewDocDraft(userId, workspaceId)
      }
      // The new page is in the list before it opens, so it is there to see and to select.
      await queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
      setAskScope(false)
      onCreated(page.id)
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  if (!ready) return <p className="hint" role="status">{t('loading')}</p>

  return (
    <div className="doc-page">
      <UnsavedBlocker active={dirty && !stored && !busy} />
      <header className="doc-draft-bar">
        <div>
          <strong>{t('docs.draft.badge')}</strong>
          <p className="hint">{stored ? t('docs.draft.hint') : t('docs.draft.hintMemory')}</p>
        </div>
        <div className="doc-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={discard}>{t('docs.draft.discard')}</Button>
          <Button type="button" disabled={!title.trim() || busy} onClick={() => setAskScope(true)}>{t('docs.draft.save')}</Button>
        </div>
      </header>
      <label className="field">
        <span>{t('docs.draft.title')}</span>
        <input value={title} aria-label={t('docs.draft.title')} placeholder={t('docs.draft.title')} onChange={(event) => setTitle(event.target.value)} />
      </label>
      <Suspense fallback={<p className="hint">{t('loading')}</p>}>
        <DocEditor
          key={`${userId ?? 'anon'}:${workspaceId}`}
          docId="draft"
          projectId={projectId}
          workspaceId={workspaceId}
          content={initial}
          editable
          files={false}
          onController={onController}
          onContentChange={onContentChange}
          open={open}
        />
      </Suspense>
      <Dialog open={askScope} title={t('docs.draft.shareTitle')} onClose={() => setAskScope(false)}>
        <ShareScopePicker workspaceId={workspaceId} name="draft-scope" value={scope} onChange={setScope} suggestedProjectId={projectId} />
        <p className="hint">{t('docs.draft.willShare', { scope: shared })}</p>
        {failed ? <p className="board-error" role="alert">{t('docs.new.error')}</p> : null}
        {earlier ? (
          <p className="board-error" role="alert">
            {t('docs.draft.earlier')}{' '}
            <Button type="button" variant="ghost" onClick={() => { setAskScope(false); onCreated(earlier) }}>{t('docs.draft.openEarlier')}</Button>
          </p>
        ) : null}
        <div className="dialog-actions">
          <Button type="button" variant="ghost" onClick={() => setAskScope(false)}>{t('docs.draft.keep')}</Button>
          <Button type="button" disabled={busy} onClick={() => void create(earlier !== null)}>
            {t(earlier ? 'docs.draft.createSeparate' : 'docs.draft.create')}
          </Button>
        </div>
      </Dialog>
    </div>
  )
}
