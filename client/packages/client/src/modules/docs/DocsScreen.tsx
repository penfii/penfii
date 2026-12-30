import { useCallback, useEffect, useRef, useState } from 'react'
import { QueryError } from '../../ui/QueryError'
import './knowledge.css'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { DocActivityKind } from '@penfii/contracts'
import { Button, Dialog, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { hasFreshQueryResult } from '../../data/queryRead'
import { DocFeedView, DocHome } from './DocHome'
import { DocPageView } from './DocPageView'
import { discardNewDocDraft, findNewDocDraft, hasOwnNewDocDraft, readNewDocDraft, takeNewDocDraft, type FoundNewDocDraft } from './newDocDraft'
import { useSession } from '../identity/useSession'
import { DocTree } from './DocTree'
import { DraftDoc } from './DraftDoc'
import { NewDocDialog } from './NewDocDialog'
import { TemplateManager } from './TemplateManager'
import type { ShareScope } from './ShareScopePicker'
import { suggestedTitle } from './templateText'
import { useDocTree, useDocTreeCommands } from './useDocs'

const FEED_KINDS: string[] = ['CREATED', 'EDITED', 'COMMENTED', 'VERSION']

/** `/w/:ws/docs` (and the Project tab, filtered to that Project). The page is chosen by `?doc=`; `&file=` or `&comment=` points into it. */
export function DocsScreen({ projectId, withTree = false }: { projectId?: string; withTree?: boolean }) {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const activeLocation = useRef<typeof location | null>(location)
  useEffect(() => {
    activeLocation.current = location
    return () => { activeLocation.current = null }
  }, [location])
  const selected = params.get('doc')
  const drafting = params.get('draft') === '1'
  const draftParent = params.get('parent')
  const feedOpen = params.get('feed') === '1'
  const userId = useSession().data?.id
  const [draftTick, setDraftTick] = useState(0)
  const commands = useDocTreeCommands(workspaceId)
  const tree = useDocTree(workspaceId, projectId ?? null)
  // "Create the first page" is only true once the list has loaded and is empty; while it loads or failed, nothing is known about the pages.
  const noPagesYet = tree.isSuccess && tree.data.length === 0
  const templates = useQuery(queries.docTemplates(workspaceId))
  // A page just created opens in the editor (`edit=1`); leaving an unsaved draft is asked about by the page (UnsavedBlocker).
  const [creating, setCreating] = useState<{ templateId?: string; defaultTitle?: string } | null>(null)
  const [managingTemplates, setManagingTemplates] = useState(false)
  // Starting a new page while this browser holds an unsaved one asks first; a draft whose place is gone asks what to do.
  const [askDraft, setAskDraft] = useState<{ parentId: string | null; found: FoundNewDocDraft } | null>(null)
  const [draftProblem, setDraftProblem] = useState<'docs.edit.draftNotTaken' | 'docs.draft.openFailed' | null>(null)
  // The draft screen opens only once it is known that no other draft has to be asked about first.
  const draftScope = `${userId ?? ''}:${workspaceId}`
  const [admittedFor, setAdmittedFor] = useState<string | null>(null)
  const admitted = drafting && admittedFor === draftScope
  const { confirm, dialog: confirmDialog } = useConfirm()
  // Why a saved draft cannot simply be resumed: its place is gone, or its parent page is now shared differently.
  const [recover, setRecover] = useState<null | { reason: 'place' } | { reason: 'sharing'; parentId: string }>(null)
  const [checkingDraft, setCheckingDraft] = useState(false)
  // A link can point into the page: at a file of its body (`file`) or at a comment (`comment`).
  const target = { file: params.get('file'), comment: params.get('comment') }
  const select = (id: string | null, options?: { edit?: boolean }) => {
    const next = new URLSearchParams(params)
    next.delete('draft')
    next.delete('parent')
    next.delete('file')
    next.delete('comment')
    if (id) next.set('doc', id)
    else next.delete('doc')
    if (id && options?.edit) next.set('edit', '1')
    else next.delete('edit')
    setParams(next)
  }
  /** `fresh`: the person chose a new draft, so drafts of closed tabs are not asked about. */
  const startDraft = (parentId: string | null, fresh = false) => {
    const next = new URLSearchParams(params)
    next.delete('doc')
    next.delete('edit')
    next.delete('file')
    next.delete('comment')
    next.set('draft', '1')
    if (parentId) next.set('parent', parentId)
    else next.delete('parent')
    setParams(next, fresh ? { state: { freshDraft: true } } : undefined)
  }
  const discardDraft = async (found: Pick<FoundNewDocDraft, 'from' | 'raw'> & { oldFormat?: boolean }) => {
    if (!userId) return false
    if (found.oldFormat && !await confirm({ title: t('docs.draft.oldFormatDiscardTitle'), body: t('docs.draft.oldFormatDiscard'), confirmLabel: t('docs.home.draft.discard') })) return false
    // False leaves it (its tab is open, or it changed): the offer is looked up again and says what there is now.
    await discardNewDocDraft(userId, workspaceId, found)
    setDraftTick((n) => n + 1)
    return true
  }
  const offered = (found: FoundNewDocDraft) => ({ from: found.from, raw: found.raw, oldFormat: found.draft.oldFormat })
  const discardOwnDraft = () => discardDraft({ from: 'own', raw: '', oldFormat: userId ? readNewDocDraft(userId, workspaceId)?.oldFormat : false })
  /** Resumes the offered draft (taking it over first) where it was started, if that place is still there; otherwise asks. */
  const continueDraft = async (found: FoundNewDocDraft) => {
    if (checkingDraft || !userId) return
    setDraftProblem(null)
    const taken = await takeNewDocDraft(userId, workspaceId, found)
    if (activeLocation.current !== location) return
    // The draft screen is mounted anew for a draft that just became this tab's. Not for its own: what is on screen may
    // be newer than what storage could keep.
    if (found.from !== 'own' || !admitted) setDraftTick((n) => n + 1)
    if (!taken) {
      setDraftProblem('docs.edit.draftNotTaken')
      if (drafting && !admitted) select(null)
      return
    }
    const saved = readNewDocDraft(userId, workspaceId)
    const parent = saved?.context?.parentId ?? null
    const draftProject = saved?.context?.projectId ?? null
    const projectChanged = saved?.context !== undefined && draftProject !== (projectId ?? null)
    if (projectChanged) {
      setRecover({ reason: 'place' })
      return
    }
    if (parent) {
      setCheckingDraft(true)
      const previousUpdatedAt = tree.dataUpdatedAt
      const latest = await tree.refetch({ cancelRefetch: false })
      setCheckingDraft(false)
      if (activeLocation.current !== location) return
      if (!hasFreshQueryResult(latest, previousUpdatedAt) || !latest.isSuccess) {
        // Where it belongs cannot be checked: the draft (now this tab's) stays, and is offered again from the home.
        setDraftProblem('docs.draft.openFailed')
        if (drafting && !admitted) select(null)
        return
      }
      const node = latest.data.find((item) => item.id === parent)
      if (!node || !node.rights.edit) {
        setRecover({ reason: 'place' })
        return
      }
      // PFI-078 #9: the parent is still there and editable, but no longer shared as when the draft was started.
      const startedAs = saved?.context?.parentVisibility
      if (startedAs && node.visibility !== startedAs) {
        setRecover({ reason: 'sharing', parentId: parent })
        return
      }
    }
    startDraft(parent)
  }
  /** "New document": with a saved draft in this browser the person chooses to continue it or to discard it first. */
  const requestDraft = async (parentId: string | null) => {
    const found = userId ? await findNewDocDraft(userId, workspaceId) : null
    if (activeLocation.current !== location) return
    if (found) setAskDraft({ parentId, found })
    else startDraft(parentId, true)
  }
  const fresh = (location.state as { freshDraft?: boolean } | null)?.freshDraft === true
  // Opening the draft address: this tab's own draft opens at once; a draft left elsewhere is asked about first.
  useEffect(() => {
    if (!drafting || admitted || !userId) return
    if (fresh || hasOwnNewDocDraft(userId, workspaceId)) {
      setAdmittedFor(draftScope)
      return
    }
    let live = true
    void findNewDocDraft(userId, workspaceId).then((found) => {
      if (!live) return
      if (found) setAskDraft({ parentId: draftParent, found })
      else setAdmittedFor(draftScope)
    })
    return () => { live = false }
    // Once for each visit of the address.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafting, userId, workspaceId, location.key])
  useEffect(() => {
    if (!drafting) setAdmittedFor(null)
  }, [drafting])
  /** Leaves the question unanswered: nothing of a closed tab is taken, and no empty draft opens in its place. */
  const leaveQuestion = () => {
    setAskDraft(null)
    if (drafting && !admitted) select(null)
  }
  const onEditStarted = useCallback(() => {
    setParams((current) => {
      const next = new URLSearchParams(current)
      next.delete('edit')
      return next
    }, { replace: true })
  }, [setParams])
  useEffect(() => {
    // `?doc=new` was the old placeholder; a page needs a title now, so it asks for one.
    if (selected === 'new') {
      setCreating({})
      const next = new URLSearchParams(params)
      next.delete('doc')
      setParams(next, { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])

  async function create(title: string, scope: ShareScope, placeProjectId: string | null, key: string) {
    const page = await commands.create.mutateAsync({
      key,
      title,
      projectId: placeProjectId,
      templateId: creating?.templateId,
      visibility: scope.visibility,
      scopeProjectId: scope.projectId,
      scopeTeamId: scope.teamId,
    })
    setCreating(null)
    select(page.id, { edit: true })
  }

  const leaveRecover = () => {
    setRecover(null)
    if (drafting && !admitted) select(null)
  }
  const content = drafting && !admitted ? (
    <p className="hint" role="status">{t('loading')}</p>
  ) : drafting ? (
    <DraftDoc
      key={draftTick}
      workspaceId={workspaceId}
      projectId={projectId ?? null}
      parentId={draftParent}
      onCreated={(id) => select(id, { edit: true })}
      onDiscard={() => select(null)}
    />
  ) : selected && selected !== 'new' ? (
    <DocPageView key={selected} workspaceId={workspaceId} docId={selected} scopeProjectId={projectId} startEditing={params.get('edit') === '1'} onEditStarted={onEditStarted} target={target} />
  ) : feedOpen ? (
    <DocFeedView
      workspaceId={workspaceId}
      projectId={projectId ?? null}
      kind={FEED_KINDS.includes(params.get('feedKind') as DocActivityKind) ? (params.get('feedKind') as DocActivityKind) : null}
      // The filter lives in the address, so coming back from a page (or reloading) keeps it.
      onKind={(kind) => {
        const next = new URLSearchParams(params)
        if (kind) next.set('feedKind', kind)
        else next.delete('feedKind')
        setParams(next, { replace: true })
      }}
      onBack={() => {
        const next = new URLSearchParams(params)
        next.delete('feed')
        next.delete('feedKind')
        setParams(next)
      }}
    />
  ) : (
    <DocHome
      workspaceId={workspaceId}
      projectId={projectId ?? null}
      checkingDraft={checkingDraft}
      draftTick={draftTick}
      onNew={() => void requestDraft(null)}
      onContinueDraft={(found) => void continueDraft(found)}
      onDiscardDraft={(found) => void discardDraft(offered(found))}
      onMore={() => {
        const next = new URLSearchParams(params)
        next.set('feed', '1')
        setParams(next)
      }}
      header={
        <>
          {tree.isError ? <QueryError query={tree} /> : null}
          {draftProblem ? <p className="doc-banner is-warning" role="alert">{t(draftProblem)}</p> : null}
          <p className="hint">{noPagesYet ? t('docs.tree.empty') : t('docs.tree.pick')}</p>
          {templates.data && templates.data.length > 0 ? (
            <p className="doc-templates">
              {templates.data.map((template) => (
                <Button key={template.id} variant="secondary" onClick={() => setCreating({ templateId: template.id, defaultTitle: suggestedTitle(template.name) })}>
                  {t('docs.template.use', { name: template.name })}
                </Button>
              ))}
              <button type="button" className="link-button" onClick={() => setManagingTemplates(true)}>{t('docs.template.manageOpen')}</button>
            </p>
          ) : templates.data ? (
            <p className="doc-templates">
              <button type="button" className="link-button" onClick={() => setManagingTemplates(true)}>{t('docs.template.manageOpen')}</button>
            </p>
          ) : null}
        </>
      }
    />
  )
  const draftDialogs = (
    <>
      <Dialog open={askDraft !== null} title={t('docs.draft.ask.title')} onClose={leaveQuestion}>
        <p>{t('docs.draft.ask.body')}</p>
        {askDraft?.found.draft.oldFormat ? <p className="hint">{t('docs.draft.oldFormat')}</p> : null}
        {askDraft && askDraft.found.others > 0 ? <p className="hint">{t('docs.draft.others', { count: askDraft.found.others })}</p> : null}
        <div className="dialog-actions">
          <Button variant="ghost" onClick={leaveQuestion}>{t('docs.cancel')}</Button>
          <Button
            variant="secondary"
            onClick={() => {
              const asked = askDraft
              if (!asked) return
              setAskDraft(null)
              void discardDraft(offered(asked.found)).then((done) => {
                if (done) startDraft(asked.parentId, true)
                else if (drafting && !admitted) select(null)
              })
            }}
          >
            {t('docs.home.draft.startNew')}
          </Button>
          <Button onClick={() => { const asked = askDraft; setAskDraft(null); if (asked) void continueDraft(asked.found) }}>{t('docs.home.draft.continue')}</Button>
        </div>
      </Dialog>
      <Dialog open={recover !== null} title={recover?.reason === 'sharing' ? t('docs.draft.recover.sharingTitle') : t('docs.draft.recover.title')} onClose={leaveRecover}>
        <p>{recover?.reason === 'sharing' ? t('docs.draft.recover.sharingBody') : t('docs.draft.recover.body')}</p>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={leaveRecover}>{t('docs.cancel')}</Button>
          <Button variant="secondary" onClick={() => { leaveRecover(); void discardOwnDraft() }}>{t('docs.home.draft.discard')}</Button>
          {recover?.reason === 'sharing' ? (
            <>
              <Button variant="secondary" onClick={() => { setRecover(null); startDraft(null) }}>{t('docs.draft.recover.topLevel')}</Button>
              <Button onClick={() => { const parent = recover.parentId; setRecover(null); startDraft(parent) }}>{t('docs.draft.recover.underIt')}</Button>
            </>
          ) : (
            <Button onClick={() => { setRecover(null); startDraft(null) }}>{t('docs.draft.recover.here')}</Button>
          )}
        </div>
      </Dialog>
    </>
  )
  const dialog = (
    <>
      {confirmDialog}
      <NewDocDialog open={creating !== null} workspaceId={workspaceId} defaultTitle={creating?.defaultTitle} templateId={creating?.templateId} suggestedProjectId={projectId ?? null} place={{ projectId: projectId ?? null, underParent: false }} onCreate={create} onClose={() => setCreating(null)} />
      <TemplateManager
        workspaceId={workspaceId}
        open={managingTemplates}
        onClose={() => setManagingTemplates(false)}
        onUse={(template) => { setManagingTemplates(false); setCreating({ templateId: template.id, defaultTitle: suggestedTitle(template.name) }) }}
      />
    </>
  )
  if (!withTree) return <div className="page-scroll">{content}{dialog}{draftDialogs}</div>
  return (
    <div className="page-scroll doc-split">
      <aside className="doc-split-tree">
        <DocTree workspaceId={workspaceId} projectId={projectId ?? null} selectedId={drafting || selected === 'new' ? null : selected} onSelect={select} onDraft={(parentId) => void requestDraft(parentId)} />
      </aside>
      <div className="doc-split-main">{content}</div>
      {dialog}
      {draftDialogs}
    </div>
  )
}
