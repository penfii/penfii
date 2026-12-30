import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocPage, ReferenceKind } from '@penfii/contracts'
import { api } from '../../api'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { retryCancelledRead } from '../../data/queryRead'
import { notify } from '../../design/notices'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { parseRefs } from '../../markdown/excerpt'
import { DOC_TITLE_MAX } from '../../ui/fieldLimits'
import { noAnswer } from '../../ui/lostAnswer'
import { shortLength } from '../../ui/shortCount'
import { hasMarkers, type MergeLabels } from '../markdown-editor/mergeText'
import type { UploadSummary } from '../markdown-editor/types'
import { headingInRide } from './DocMarkdown'
import { placeInView } from './docPlace'
import { useMarkDraftSeen } from './draftExpiry'
import { clearEditDraft, editDraftBase, findEditDraft, ownEditDraft, settleEditDraft, takeEditDraft, writeEditDraft, type FoundEditDraft } from './editDraft'
import { resolveDocReferences } from './markdownProviders'
import type { useOtherSave } from './useOtherSave'

type Editing = {
  /** Remounts the editor when the draft starts over from other content. */
  seed: number
  title: string
  contentMd: string
  /** The saved title when this draft was first begun; kept with the stored draft (see `changedTitle`). */
  baseTitle: string
  /** The page's `revisionNo` when the draft started; Save sends it back. */
  baseRevision: number
  /** The saved text at `baseRevision`: what "my changes" are measured from when someone else saved first (M51). */
  baseMd: string
  /** The Version the draft was restored from, if any. */
  restoredFrom: number | null
  /** Where the writing starts: the place that was being read (CC-12). */
  caret?: { offset: number; y: number }
}

type Problem = 'conflict' | 'markers' | 'invalid' | 'error' | 'lost' | null

/**
 * The editing of one page: the draft in the boxes and in this browser, starting it, saving it and leaving it.
 * `other` is told what someone else saved meanwhile; `setNotice` says what happened in the page's banner.
 */
export function useDocEditSession({ workspaceId, docId, page, refused, viewer, startEditing, onEditStarted, topbar, other, setNotice }: {
  workspaceId: string
  docId: string
  page: UseQueryResult<DocPage>
  /** The page may no longer be read. */
  refused: boolean
  viewer: string | undefined
  startEditing: boolean
  onEditStarted: (() => void) | undefined
  /** The page's top bar: the place being read is measured against it, and Edit is found in it. */
  topbar: RefObject<HTMLDivElement | null>
  other: ReturnType<typeof useOtherSave>
  setNotice: (text: string | null) => void
}) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const { setLatest, setConflictAgain, setTooDifferent, loadLatest } = other
  const [activeEdit, setEditing] = useState<Editing | null>(null)
  const editing = page.data?.rights.edit && !refused ? activeEdit : null
  const [titleDraft, setTitleDraft] = useState('')
  const [draft, setDraft] = useState('')
  const [uploads, setUploads] = useState<UploadSummary>({ uploading: 0, failed: 0 })
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<Problem>(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [draftUnavailable, setDraftUnavailable] = useState(false)
  const [markers, setMarkers] = useState<MergeLabels | null>(null)
  const savingNow = useRef(false)
  const openingNow = useRef(false)
  const seed = useRef(0)
  const started = useRef(false)
  // Set when the person asks to leave the editor (Esc, Done): the keyboard then goes back to where editing began.
  const toEditButton = useRef(false)
  useEffect(() => {
    if (editing !== null || !toEditButton.current) return
    toEditButton.current = false
    // After the leave question, if there was one, has tried to give focus back to the editor that is gone.
    setTimeout(() => topbar.current?.querySelector<HTMLElement>('[data-doc-edit]')?.focus(), 0)
  }, [editing, topbar])
  // A draft of this page kept in this browser from an editing session that was not saved (a reload, a closed tab).
  const [draftTick, setDraftTick] = useState(0)
  const [stored, setStored] = useState<FoundEditDraft | null>(null)

  // What a save on its way carries. It is about to be the saved text: putting the old text back meanwhile is a change.
  const [sent, setSent] = useState<{ title: string; text: string } | null>(null)
  const differsFromSent = sent !== null && (draft !== sent.text || titleDraft.trim() !== sent.title)
  const dirty = editing !== null && (draft !== editing.contentMd || titleDraft.trim() !== editing.title || editing.restoredFrom !== null || differsFromSent)
  // What the boxes hold now, for a save's answer: the person may have written on since it was sent.
  const onScreen = useRef({ editing: false, draft, title: titleDraft })
  useEffect(() => { onScreen.current = { editing: editing !== null, draft, title: titleDraft } })
  const permissionLost = refused || page.data?.rights.edit === false
  // The editor holds nothing of its own, and the page was read again with a later save: its text is older than that save.
  const behind = !dirty && editing !== null && (page.data?.revisionNo ?? 0) > editing.baseRevision
  useEffect(() => {
    if (!activeEdit || !permissionLost) return
    setEditing(null)
    setDraft('')
    setTitleDraft('')
    setDiscardOpen(false)
  }, [activeEdit, permissionLost])

  useEffect(() => {
    if (!editing || !viewer || permissionLost) return
    if (!dirty) {
      clearEditDraft(viewer, docId)
      return
    }
    writeEditDraft(viewer, docId, { markdown: draft, title: titleDraft, baseRevision: editing.baseRevision, baseTitle: editing.baseTitle, baseMarkdown: editing.baseMd, restoredFrom: editing.restoredFrom, staleRestricted: 0, ...(markers ? { markers } : {}) })
  }, [editing, viewer, permissionLost, dirty, docId, draft, titleDraft, markers])

  useMarkDraftSeen(editing && viewer ? editDraftBase(viewer, docId) : null)

  // The draft this tab would continue, shown on the page while it is read (M52: its own, else a closed tab's).
  const reading = activeEdit === null
  useEffect(() => {
    if (!reading || !viewer) return
    let live = true
    void findEditDraft(viewer, docId).then((found) => { if (live) setStored(found) })
    return () => { live = false }
  }, [reading, viewer, docId, draftTick])

  // Leaving the tab with a draft that was not saved would lose it: ask first.
  useEffect(() => {
    if (!dirty) return
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [dirty])

  /** Starts a draft from the page as it is now on the server (or this browser's kept draft of it). */
  const beginEdit = useCallback(
    async (discardStored = false) => {
      if (openingNow.current) return
      openingNow.current = true
      // The place being read, measured before anything changes on the screen (CC-12).
      const reading = placeAtTopOfView(topbar.current, queryClient.getQueryData<DocPage>(queryKeys.doc(docId))?.contentMd ?? '')
      setProblem(null)
      setNotice(null)
      setDraftUnavailable(false)
      setLatest(null)
      setMarkers(null)
      try {
        const fresh = await retryCancelledRead(() => queryClient.fetchQuery({ ...queries.doc(docId), staleTime: 0 }))
        if (!fresh.rights.edit) return
        if (discardStored && viewer) clearEditDraft(viewer, docId)
        // M52: this tab's own draft, else the newest of a closed tab, which this tab takes over; others are counted.
        const found = !discardStored && viewer ? await findEditDraft(viewer, docId) : null
        let savedDraft = found?.draft ?? null
        if (viewer && found?.draft && found.tab !== null && !await takeEditDraft(viewer, docId, found.tab)) {
          // Its tab came back, another tab took it, or storage refused: the draft stays where it is.
          setNotice(t('docs.edit.draftNotTaken'))
          setDraftTick((n) => n + 1)
          return
        }
        // What moved may be newer than what was found: its tab can have written again and closed meanwhile.
        if (viewer && savedDraft) savedDraft = ownEditDraft(viewer, docId) ?? savedDraft
        const tabs = [
          found && found.others > 0 ? t('docs.edit.otherDrafts', { count: found.others }) : '',
          found && found.elsewhere > 0 ? t('docs.edit.otherTab') : '',
        ].filter(Boolean).join(' ')
        if (savedDraft) {
          // An offline draft may contain links that have since become private. Check them before
          // putting old source back into the editor.
          const items = parseRefs(savedDraft.markdown).flatMap(({ kind, id }) => kind === 'restricted' || kind === 'user'
            ? [] : [{ kind: kind.toUpperCase() as ReferenceKind, id }])
          const resolved = await resolveDocReferences(workspaceId, items)
          if (items.some(({ kind, id }) => !resolved.some((item) => item.kind === kind && item.id === id && item.available))) {
            setDraftUnavailable(true)
            return
          }
        }
        const stale = savedDraft !== null && savedDraft.baseRevision !== fresh.revisionNo
        // A draft on an older revision keeps its own hidden references: re-applying it on the latest carries them (M63).
        const incoming = savedDraft?.markdown ?? fresh.contentMd
        // The place read is a place in the saved text: only that text opens there.
        const caret = reading && !savedDraft && reading.source === fresh.contentMd ? reading.place : undefined
        setEditing({
          seed: ++seed.current,
          title: fresh.title,
          baseTitle: savedDraft?.baseTitle ?? fresh.title,
          contentMd: fresh.contentMd,
          baseRevision: savedDraft?.baseRevision ?? fresh.revisionNo,
          // A draft kept from before keeps the text it started from; an older draft without it is compared as a whole.
          baseMd: savedDraft ? (savedDraft.baseMarkdown ?? (stale ? '' : fresh.contentMd)) : fresh.contentMd,
          restoredFrom: savedDraft?.restoredFrom ?? null,
          caret,
        })
        setDraft(incoming)
        // R1: a disagreement marked by an earlier re-apply still blocks Save until it is settled.
        setMarkers(savedDraft?.markers ?? null)
        setUploads({ uploading: 0, failed: 0 })
        setTitleDraft(savedDraft?.title ?? fresh.title)
        if (stale) {
          setProblem('conflict')
          setLatest(fresh)
        }
        // A draft from an earlier session is never put back silently (CC-14).
        if (savedDraft) setNotice([t('docs.edit.draftResumed', { time: formatMessageTime(new Date(savedDraft.savedAt).toISOString(), locale) }), tabs].filter(Boolean).join(' '))
        else if (tabs) setNotice(tabs)
      } catch {
        setNotice(t('docs.loadError'))
      } finally {
        openingNow.current = false
      }
    },
    [docId, queryClient, t, viewer, workspaceId, locale, setLatest, setNotice, topbar],
  )

  useEffect(() => {
    if (startEditing && !started.current && page.data?.rights.edit) {
      started.current = true
      void beginEdit()
      onEditStarted?.()
    }
  }, [startEditing, page.data, beginEdit, onEditStarted])

  /**
   * Saves the draft. Saving keeps the writer in the text (M39): the draft becomes the new saved state and the editor stays
   * as it is (caret, scroll, focus). `finish` (Ctrl+Enter, "Save and finish") leaves editing after a successful save.
   * The answer settles only what was sent: what was written meanwhile stays, on the page and in this browser, and the
   * editor stays open for it. `overwrite.carry` puts such text on top of the other person's save, as `text` was.
   */
  async function save(finish = false, overwrite?: { revisionNo: number; text: string; carry: (written: string) => string }): Promise<boolean> {
    if (!editing || savingNow.current || (problem === 'conflict' && overwrite === undefined) || uploads.uploading > 0 || uploads.failed > 0 || !page.data?.rights.edit) return false
    const title = titleDraft.trim()
    if (!title || shortLength(title) > DOC_TITLE_MAX) return false
    // A disagreement left marked in the text by "re-apply" is never saved as if it were content.
    const text = overwrite?.text ?? draft
    if (markers && hasMarkers(text, markers)) {
      setProblem('markers')
      return false
    }
    savingNow.current = true
    setSaving(true)
    setSent({ title, text })
    setProblem(null)
    try {
      // Only an explicit overwrite (asked and confirmed, the other text kept as a Version) saves against a newer revision.
      const saved = await api.saveDoc(docId, { expectedRevisionNo: overwrite?.revisionNo ?? editing.baseRevision, title, contentMd: text })
      queryClient.setQueryData(queryKeys.doc(docId), saved)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.all.docReferences }),
      ])
      const newer = (written: string) => (written === draft ? text : overwrite ? overwrite.carry(written) : written)
      // The stored draft is asked, not the boxes: the page may have been left, or opened again, since the save was sent.
      if (viewer) {
        const kept = ownEditDraft(viewer, docId)
        settleEditDraft(viewer, docId)
        if (kept && (kept.markdown !== draft || kept.title !== titleDraft)) {
          writeEditDraft(viewer, docId, { markdown: newer(kept.markdown), title: kept.title === titleDraft ? saved.title : kept.title, baseRevision: saved.revisionNo, baseTitle: saved.title, baseMarkdown: text, restoredFrom: null, staleRestricted: 0 })
        }
      }
      const writtenSince = onScreen.current.editing && (onScreen.current.draft !== draft || onScreen.current.title !== titleDraft)
      setLatest(null)
      setConflictAgain(false)
      setMarkers(null)
      if (finish && !writtenSince) setEditing(null)
      else {
        setEditing((current) => current && { ...current, title: saved.title, contentMd: text, baseMd: text, baseRevision: saved.revisionNo, restoredFrom: null })
        setDraft(newer)
        setTitleDraft((written) => (written === titleDraft ? saved.title : written))
        setNotice(null)
      }
      // Writing on, the status beside the buttons says it ("Saved · time"); a second live message would be read twice.
      if (finish && !writtenSince) notify({ message: t('docs.saved') })
      return true
    } catch (error) {
      if (isApiError(error) && (error.status === 409 || error.code === 'restricted_token_invalid')) {
        // The text stays exactly as written, hidden references included: the conflict panel offers the choice (M63).
        setProblem('conflict')
        setTooDifferent(false)
        void loadLatest()
      }
      else if (isApiError(error) && (error.status === 422 || error.status === 400)) setProblem('invalid')
      else setProblem(noAnswer(error) ? 'lost' : 'error')
      return false
    } finally {
      savingNow.current = false
      setSaving(false)
      setSent(null)
    }
  }

  /** Finishing a draft with nothing changed just leaves; with changes it asks: save and finish, keep editing, or discard. */
  function finish() {
    toEditButton.current = true
    if (dirty) setDiscardOpen(true)
    else leaveEditing()
  }
  async function saveAndFinish() {
    // Whatever the outcome, the question is answered; a failure is shown on the page with Retry.
    setDiscardOpen(false)
    await save(true)
  }
  function leaveEditing() {
    if (viewer) clearEditDraft(viewer, docId)
    setDiscardOpen(false)
    setEditing(null)
    setProblem(null)
  }

  // Ctrl+S (⌘S) saves the draft, as the editor's shortcut list says; the browser's own "save page" never opens while editing.
  const canSave = editing !== null && !saving && page.data?.rights.edit === true && uploads.uploading === 0 && uploads.failed === 0 && problem !== 'conflict' && titleDraft.trim().length > 0 && shortLength(titleDraft) <= DOC_TITLE_MAX && (dirty || problem !== null)
  const latestSave = useRef(save)
  useEffect(() => { latestSave.current = save })
  useEffect(() => {
    if (!editing) return
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return
      event.preventDefault()
      if (canSave) void latestSave.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [editing, canSave])

  return { editing, setEditing, titleDraft, setTitleDraft, draft, setDraft, uploads, setUploads, saving, problem, setProblem, discardOpen, setDiscardOpen, draftUnavailable, markers, setMarkers, openingNow, seed, draftTick, setDraftTick, stored, dirty, behind, beginEdit, save, finish, saveAndFinish, leaveEditing, canSave }
}

/** The place at the top of the read view, just under the top bar, in the saved text. */
function placeAtTopOfView(bar: HTMLElement | null, savedMd: string): { source: string; place: { offset: number; y: number } } | null {
  const body = document.querySelector('.doc-content .md-body')
  const barBottom = bar?.getBoundingClientRect().bottom ?? 0
  // L22: during a ride to a heading the place is that heading, where it is going to stand, not the text passing by.
  const heading = headingInRide()
  if (heading && body?.contains(heading)) {
    const place = placeInView(body, savedMd, heading.getBoundingClientRect().top + 1)
    return place ? { source: savedMd, place: { offset: place.offset, y: barBottom + 12 } } : null
  }
  const place = placeInView(body, savedMd, barBottom + 8)
  return place ? { source: savedMd, place } : null
}
