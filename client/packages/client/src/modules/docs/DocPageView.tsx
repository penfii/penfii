import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import { DocDeleteEntry, DocPlaceDialogs, DocPlaceEntries, type PlaceAction } from './DocPlaceMenu'
import { DocCrumb } from './DocCrumb'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { isAccessRefusal } from '../../app/accessRefusal'
import type { DocPage, ReferenceKind } from '@penfii/contracts'
import { formatMessageTime } from '../../format'
import { api } from '../../api'
import { Button, Dialog, EmptyState } from '../../design/ui'
import { AccessEnded } from '../../ui/AccessEnded'
import { Sheet } from '../../design/Sheet'
import { useAsideAsSheet, useAsideCollapsed } from './asidePreference'
import { Link, useLocation, useNavigate } from 'react-router'
import { notify } from '../../design/notices'
import { MoreIcon } from '../../design/icons'
import { useI18n } from '../../i18n/I18nProvider'
import { queryKeys } from '../../queryKeys'
import { queries } from '../../queries'
import { retryCancelledRead } from '../../queryRead'
import { takeOwnMove } from './ownMoves'
import { useSession } from '../identity/useSession'
import { DocAccessDialog } from './DocAccessDialog'
import { DocBackrefs } from './DocBackrefs'
import { DocComments } from './DocComments'
import { TrashBanner, usePurgeDoc, useRestoreDoc } from './DocTrash'
import { DocSelectionTicket, useTicketFromDoc } from './ticketFromDoc'
import { DocHistoryDialog } from './DocHistoryDialog'
import { UnsavedBlocker } from '../../ui/UnsavedBlocker'
import { Popover } from '../work/Popover'
import { ResizablePanel } from '../../shell/ResizablePanel'
import { useScopeLabel } from './useScopeLabel'
import type { UploadSummary } from '../markdown-editor/types'
import { DocMarkdown, headingInRide, headingTargetId, scrollToHeading } from './DocMarkdown'
import { clearEditDraft, discardEditDraft, findEditDraft, ownEditDraft, settleEditDraft, takeEditDraft, writeEditDraft, type FoundEditDraft } from './editDraft'
import { placeInView } from './docPlace'
import { resolveDocReferences } from './markdownProviders'
import { markdownHeadings, parseRefs } from '../../markdown/excerpt'
import type { HeadingEntry } from '../../markdown/plugins'
import { useDocLive } from './docLive'
import { DocConflict } from './DocConflict'
import { hasMarkers, markedParts, type MergeLabels } from '../markdown-editor/mergeText'
import { carryRestricted, reapplyKeepingRestricted } from '../markdown-editor/restrictedMerge'
import { FavoriteButton } from '../personal/SavedButtons'
import { quoted, useRevealTarget } from './revealTarget'
import './docReading.css'
import { CountedInput } from '../../ui/countedInput'
import { DOC_TITLE_MAX, TEMPLATE_NAME_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../markdown-editor/shortCount'

// Only an editing session loads the editor.
const DocEditor = lazy(() => import('./DocEditor'))

/** The draft of one editing session. It lives in the browser until Save. */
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

/** Stands for the time while the "Saved · {time}" sentence is cut around it (PFI-143). */
const SAVED_AT_MARK = '\u0001'

/**
 * "Saved · 12:57 AM" with the time kept in one piece: when the status has to wrap (a narrow bar, a large text size) it breaks
 * after the dot and never inside the time. The words are the same sentence, so what a screen reader says does not change.
 */
function SavedAt({ text, time }: { text: string; time: string }) {
  const [before = '', after = ''] = text.split(SAVED_AT_MARK)
  return <>{before}<span className="doc-status-time">{time}</span>{after}</>
}

type Problem = 'conflict' | 'markers' | 'invalid' | 'error' | null

/**
 * Whether a draft's title is the person's own writing, and so may be shown where nothing of the page may: it differs from
 * every saved title known. With none to compare with it is taken as unchanged.
 */
function changedTitle(title: string, ...saved: Array<string | undefined>): boolean {
  const known = saved.filter((value) => value !== undefined)
  return title.trim() !== '' && known.length > 0 && !known.includes(title)
}

/**
 * One page. Read: the saved document with Edit, Create Version and History. Edit: a draft with Save
 * and Cancel. Save replaces the saved document and creates no Version; Create Version freezes the
 * saved document into History; Restore only loads a Version into a new draft.
 */
export function DocPageView({
  workspaceId,
  docId,
  startEditing = false,
  onEditStarted,
  target,
  scopeProjectId,
}: {
  workspaceId: string
  docId: string
  /** The Project whose tab shows the page (`null`: the all-docs screen has none; leave out for no scope check). */
  scopeProjectId?: string,
  /** Open straight into editing (a page that was just created). */
  startEditing?: boolean
  /** Called once that request was carried out, so the address stops asking for it. */
  onEditStarted?: () => void
  /** What a link pointed at in the page: a file of its body or a comment. */
  target?: { file: string | null; comment: string | null }
}) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const session = useSession()
  const viewer = session.data?.id
  const [asideCollapsed, setAsideCollapsed] = useAsideCollapsed(session.data?.id ?? '')
  const asideAsSheet = useAsideAsSheet()
  const [asideSheetOpen, setAsideSheetOpen] = useState(false)
  // Move, Delete or a refused copy asked for from the More menu (PR-25).
  const [placeAction, setPlaceAction] = useState<PlaceAction>(null)
  const page = useQuery({ ...queries.doc(docId), retry: false })
  // A page that can no longer be read leaves the tree too (SI-04), not only the main area.
  // Refused now, or refused and being asked again: a refusal empties the query but not the time it was last read.
  // A passing error after the refusal does not end it: only an answer does.
  const refused = (page.isError && isAccessRefusal(page.error)) || (page.data === undefined && page.dataUpdatedAt > 0)
  const gone = page.isError && isAccessRefusal(page.error)
  useEffect(() => {
    if (gone) void queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) })
  }, [gone, queryClient, workspaceId])
  // Other people's saved changes (and the loss of the page) reach this page while it is open, read or being edited.
  useDocLive(docId, workspaceId)
  // A page in the trash is read-only here; restoring it or erasing it for good is asked for in its banner.
  const navigate = useNavigate()
  const restoreFlow = useRestoreDoc(workspaceId)
  const purgeFlow = usePurgeDoc(workspaceId, () => void navigate(`/w/${workspaceId}/docs`))
  // PFI-085 #7: the page's place (its project and parent) when it was opened. A change that this tab did not make is
  // someone else's move, and the reader is told where the page is now.
  const place = page.data ? `${page.data.projectId ?? ''}/${page.data.parentId ?? ''}` : null
  const seenPlace = useRef<string | null>(null)
  const [movedByOther, setMovedByOther] = useState(false)
  useEffect(() => {
    if (place === null) return
    if (seenPlace.current === null) {
      seenPlace.current = place
      // A note left from a move made before this page was open is about a change it never saw.
      takeOwnMove(docId)
      return
    }
    if (place === seenPlace.current) return
    seenPlace.current = place
    setMovedByOther(!takeOwnMove(docId))
  }, [place, docId])
  const space = useQuery(queries.space(workspaceId))
  const placeTree = useQuery({ ...queries.docTree(workspaceId, null), enabled: movedByOther })
  const sharedWith = useScopeLabel(workspaceId, { visibility: page.data?.visibility ?? 'WORKSPACE', projectId: page.data?.scopeProjectId ?? null, teamId: page.data?.scopeTeamId ?? null })
  // Opening a page I can read is noted in my own history once per open (the page itself is not touched).
  // A page in the trash is not noted: the server refuses it (and its incoming links) until it is restored.
  const opened = page.isSuccess && !page.data.trash
  useEffect(() => {
    if (!opened) return
    void Promise.resolve().then(() => api.recordDocView(docId)).catch(() => undefined)
  }, [docId, opened])
  // The saved title as last read, kept to compare a draft's title with once the page itself is gone from the cache.
  const [lastRead, setLastRead] = useState<string>()
  if (page.data && page.data.title !== lastRead) setLastRead(page.data.title)
  const [activeEdit, setEditing] = useState<Editing | null>(null)
  const editing = page.data?.rights.edit && !refused ? activeEdit : null
  const [titleDraft, setTitleDraft] = useState('')
  const [draft, setDraft] = useState('')
  const [uploads, setUploads] = useState<UploadSummary>({ uploading: 0, failed: 0 })
  const [discardMineOpen, setDiscardMineOpen] = useState(false)
  /** The latest text is too different to be matched line by line: the choice is by side (X2-12). */
  const [tooDifferent, setTooDifferent] = useState(false)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<Problem>(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [accessOpen, setAccessOpen] = useState(false)
  const [templateOpen, setTemplateOpen] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [draftUnavailable, setDraftUnavailable] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [versioning, setVersioning] = useState(false)
  const [layoutBusy, setLayoutBusy] = useState(false)
  // M51: the page as someone else saved it while this draft was open, and how the person is settling it.
  const [latest, setLatest] = useState<DocPage | null>(null)
  const [conflictAgain, setConflictAgain] = useState(false)
  const [overwriteOpen, setOverwriteOpen] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [markers, setMarkers] = useState<MergeLabels | null>(null)
  const people = useQuery({ ...queries.people(workspaceId), enabled: latest !== null })
  const savingNow = useRef(false)
  const openingNow = useRef(false)
  const seed = useRef(0)
  const started = useRef(false)
  const topbar = useRef<HTMLDivElement>(null)
  // Set when the person asks to leave the editor (Esc, Done): the keyboard then goes back to where editing began.
  const toEditButton = useRef(false)
  useEffect(() => {
    if (editing !== null || !toEditButton.current) return
    toEditButton.current = false
    // After the leave question, if there was one, has tried to give focus back to the editor that is gone.
    setTimeout(() => topbar.current?.querySelector<HTMLElement>('[data-doc-edit]')?.focus(), 0)
  }, [editing])
  // A draft of this page kept in this browser from an editing session that was not saved (a reload, a closed tab).
  const [draftTick, setDraftTick] = useState(0)
  const [stored, setStored] = useState<FoundEditDraft | null>(null)

  const movedProject = (projectId: string | null) =>
    projectId ? (space.data?.projects.find((project) => project.id === projectId)?.name ?? t('docs.move.repair.someProject')) : t('docs.home.projects.none')
  const dirty = editing !== null && (draft !== editing.contentMd || titleDraft.trim() !== editing.title || editing.restoredFrom !== null)
  const permissionLost = refused || page.data?.rights.edit === false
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

  // The editor's tools stay under the top bar while the page scrolls (CC-10); the bar is taller when its actions wrap.
  useEffect(() => {
    const bar = topbar.current
    const pageEl = bar?.parentElement
    if (!bar || !pageEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => pageEl.style.setProperty('--doc-topbar-h', `${String(bar.offsetHeight)}px`))
    observer.observe(bar)
    return () => observer.disconnect()
  }, [page.isSuccess])

  const headingPrefix = `doc-${docId}-`
  const savedMd = page.data?.contentMd ?? ''
  const contentRef = useRef<HTMLDivElement>(null)
  const makeTicket = useTicketFromDoc({ id: docId, title: page.data?.title ?? '', projectId: page.data?.projectId ?? null, scopeProjectId: page.data?.scopeProjectId ?? null })
  const headings = useMemo(() => markdownHeadings(savedMd, headingPrefix), [savedMd, headingPrefix])
  const fileId = target?.file?.toLowerCase()
  const hasFile = !editing && fileId && parseRefs(savedMd).some((ref) => ref.kind === 'file' && ref.id === fileId)
  useRevealTarget(hasFile ? `.doc-content [data-file-id="${quoted(fileId)}"]` : null)
  // A link to a heading of this page (`?doc=<id>#slug`, or the page reloaded with its hash) opens at that heading.
  const { hash } = useLocation()
  const anchorId = !editing && page.isSuccess && !hasFile && !target?.comment ? headingTargetId(headingPrefix, hash) : null
  useRevealTarget(anchorId ? `.doc-content [id="${quoted(anchorId)}"]` : null)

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
          found && found.others > 0 ? t('docs.edit.otherDrafts', { count: String(found.others) }) : '',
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
    [docId, queryClient, t, viewer, workspaceId, locale],
  )

  useEffect(() => {
    if (startEditing && !started.current && page.data?.rights.edit) {
      started.current = true
      void beginEdit()
      onEditStarted?.()
    }
  }, [startEditing, page.data, beginEdit, onEditStarted])

  const savingTemplate = useRef(false)
  async function saveAsTemplate() {
    const name = templateName.trim()
    // Enter again while the first one is on its way would make a second template.
    if (!name || shortLength(templateName) > TEMPLATE_NAME_MAX || savingTemplate.current) return
    savingTemplate.current = true
    try {
      await api.createDocTemplate(workspaceId, name, docId)
      await queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) })
      setTemplateOpen(false)
    } catch {
      setNotice(t('docs.template.error'))
    } finally {
      savingTemplate.current = false
    }
  }

  /** Puts a Version back as a new revision, on the server (the same operation as the API and MCP). */
  async function restore(versionNo: number) {
    const base = queryClient.getQueryData<DocPage>(queryKeys.doc(docId))?.revisionNo ?? data.revisionNo
    try {
      const restored = await api.restoreDocVersion(docId, versionNo, base)
      queryClient.setQueryData(queryKeys.doc(docId), restored)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.all.docReferences }),
      ])
      notify({ message: restored.keptVersionNo != null
        ? t('docs.history.restoredKept', { no: String(versionNo), kept: String(restored.keptVersionNo) })
        : t('docs.history.restored', { no: String(versionNo) }) })
    } catch (error) {
      if (isApiError(error) && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) })
        notify({ message: t('docs.history.restoreConflict') })
      } else {
        notify({ message: t('docs.history.restoreError') })
      }
    }
  }

  /**
   * Saves the draft. Saving keeps the writer in the text (M39): the draft becomes the new saved state and the editor stays
   * as it is (caret, scroll, focus). `finish` (Ctrl+Enter, "Save and finish") leaves editing after a successful save.
   */
  async function save(finish = false, overwrite?: { revisionNo: number; text: string }): Promise<boolean> {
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
      if (viewer) settleEditDraft(viewer, docId)
      setLatest(null)
      setConflictAgain(false)
      setMarkers(null)
      if (finish) setEditing(null)
      else {
        setEditing((current) => current && { ...current, title: saved.title, contentMd: text, baseMd: text, baseRevision: saved.revisionNo, restoredFrom: null })
        if (text !== draft) setDraft(text)
        setTitleDraft(saved.title)
        setNotice(null)
      }
      // Writing on, the status beside the buttons says it ("Saved · time"); a second live message would be read twice.
      if (finish) notify({ message: t('docs.saved') })
      return true
    } catch (error) {
      if (isApiError(error) && (error.status === 409 || error.code === 'restricted_token_invalid')) {
        // The text stays exactly as written, hidden references included: the conflict panel offers the choice (M63).
        setProblem('conflict')
        setTooDifferent(false)
        void loadLatest()
      }
      else if (isApiError(error) && (error.status === 422 || error.status === 400)) setProblem('invalid')
      else setProblem('error')
      return false
    } finally {
      savingNow.current = false
      setSaving(false)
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
  /** What someone else saved, for the comparison; a second newer save in the meantime is said. */
  async function loadLatest(): Promise<DocPage | null> {
    try {
      const fresh = await retryCancelledRead(() => queryClient.fetchQuery({ ...queries.doc(docId), staleTime: 0 }))
      setLatest((before) => {
        setConflictAgain(before !== null && before.revisionNo !== fresh.revisionNo)
        return fresh
      })
      return fresh
    } catch {
      setNotice(t('docs.loadError'))
      return null
    }
  }

  /** Drop my changes: the draft starts over from the latest saved page. */
  async function discardMine() {
    if (openingNow.current) return
    openingNow.current = true
    try {
      const fresh = await retryCancelledRead(() => queryClient.fetchQuery({ ...queries.doc(docId), staleTime: 0 }))
      if (!fresh.rights.edit) return
      setEditing({ seed: ++seed.current, title: fresh.title, baseTitle: fresh.title, contentMd: fresh.contentMd, baseMd: fresh.contentMd, baseRevision: fresh.revisionNo, restoredFrom: null })
      setTitleDraft(fresh.title)
      setDraft(fresh.contentMd)
      setUploads({ uploading: 0, failed: 0 })
      setDiscardMineOpen(false)
      setTooDifferent(false)
      setProblem(null)
      setLatest(null)
      setConflictAgain(false)
      setMarkers(null)
    } catch {
      setNotice(t('docs.loadError'))
    } finally {
      openingNow.current = false
    }
  }

  const savedByName = latest
    ? (people.data?.find((person) => person.userId === latest.updatedBy)?.displayName ?? t('docs.conflict.someone'))
    : ''
  const savedAtText = latest?.updatedAt ? formatMessageTime(latest.updatedAt, locale) : ''

  /** My changes since my base, put on top of the latest; where both changed the same lines, both stay, marked. */
  function reapply() {
    if (!editing || !latest) return
    const labels: MergeLabels = { mine: t('docs.conflict.markerMine'), middle: '=======', theirs: t('docs.conflict.markerTheirs', { name: savedByName }) }
    const merged = reapplyKeepingRestricted(editing.baseMd, draft, latest.contentMd, labels)
    // Matched line by line it would be one block of both whole texts: the person chooses by side instead (X2-12).
    if (merged.tooDifferent) {
      setTooDifferent(true)
      return
    }
    const mineTitle = titleDraft.trim()
    const title = mineTitle === editing.title ? latest.title : mineTitle
    // R2: both changed the title differently. Mine stays (it is what the person is writing), and theirs is named.
    const titleClash = mineTitle !== editing.title && latest.title !== editing.title && latest.title !== mineTitle
    // L21: with parts to settle, the caret waits at the first one, a third down the window.
    const firstMark = merged.conflicts > 0 ? merged.text.indexOf(labels.mine) : -1
    const caret = firstMark >= 0 ? { offset: firstMark, y: Math.round(window.innerHeight / 3) } : undefined
    setEditing({ seed: ++seed.current, title: latest.title, baseTitle: latest.title, contentMd: latest.contentMd, baseMd: latest.contentMd, baseRevision: latest.revisionNo, restoredFrom: editing.restoredFrom, caret })
    setDraft(merged.text)
    setTitleDraft(title)
    setProblem(null)
    setLatest(null)
    setConflictAgain(false)
    setTooDifferent(false)
    // Lines still marked from an earlier re-apply keep Save refused too.
    setMarkers(merged.conflicts > 0 ? labels : markers && hasMarkers(merged.text, markers) ? markers : null)
    const notes = [
      merged.dropped > 0 ? t('docs.conflict.refsDropped', { count: String(merged.dropped) }) : '',
      titleClash ? t('docs.conflict.titleKept', { name: savedByName, theirs: latest.title }) : '',
    ].filter(Boolean)
    setNotice(notes.length > 0 ? notes.join(' ') : null)
    // The caret goes to the first marked part (the new editor opens there, with the focus); the bar under the tools says how many.
    if (merged.conflicts > 0) say(t('docs.conflict.reapplied', { count: String(merged.conflicts) }))
  }

  /** What a screen reader is told once (not each time a count changes): it clears itself, so the same words can be said again. */
  const [announcement, setAnnouncement] = useState('')
  const sayTimer = useRef<number | undefined>(undefined)
  function say(text: string) {
    window.clearTimeout(sayTimer.current)
    setAnnouncement(text)
    sayTimer.current = window.setTimeout(() => setAnnouncement(''), 6000)
  }
  useEffect(() => () => window.clearTimeout(sayTimer.current), [])
  /** The writing; the last marked part settled by the person's own edit is said once. */
  function changeDraft(text: string) {
    if (markers && markedParts(draft, markers).count > 0 && markedParts(text, markers).count === 0) say(t('docs.conflict.allSettled'))
    setDraft(text)
  }

  /** Overwrite, asked and confirmed: what the other person saved is kept as a Version before my draft replaces it. */
  async function overwrite() {
    if (!latest || resolving) return
    setResolving(true)
    try {
      if (latest.hasUnversionedChanges) {
        try {
          await api.createDocVersion(docId, latest.revisionNo)
        } catch (error) {
          if (isApiError(error) && error.status === 409) {
            setOverwriteOpen(false)
            await loadLatest()
            return
          }
          if (!(isApiError(error) && error.status === 422 && error.code === 'doc_version_unchanged')) {
            setNotice(t('docs.conflict.overwriteError'))
            return
          }
        }
      }
      setOverwriteOpen(false)
      // My text replaces the latest: its hidden references go as tokens of the latest; one the latest no longer has is said.
      const carried = carryRestricted(editing?.baseMd ?? '', draft, latest.contentMd)
      if (await save(false, { revisionNo: latest.revisionNo, text: carried.text })) {
        if (carried.dropped > 0) setNotice(t('docs.conflict.refsDropped', { count: String(carried.dropped) }))
        void queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) })
      }
    } finally {
      setResolving(false)
    }
  }

  /**
   * Full width is a setting of the page, saved the moment it is changed: no edit session and no Save button, and apart
   * from the draft, the revision and the Versions (a draft that is open stays as it is). The page follows the choice
   * at once; if the server refuses it, the page goes back to what is stored and says so.
   */
  async function changeLayout(next: boolean) {
    if (layoutBusy) return
    setLayoutBusy(true)
    const key = queryKeys.doc(docId)
    const setWide = (fullWidth: boolean) => queryClient.setQueryData<DocPage>(key, (old) => (old ? { ...old, fullWidth } : old))
    const before = queryClient.getQueryData<DocPage>(key)?.fullWidth === true
    setWide(next)
    try {
      const saved = await api.updateDoc(docId, { fullWidth: next })
      setWide(saved.fullWidth === true)
    } catch {
      // What is really stored, not a guess: ask, and fall back to the value from before when that fails too.
      const stored = await api.getDoc(docId).then((fresh) => fresh.fullWidth === true, () => before)
      setWide(stored)
      notify({ message: t('docs.layout.error') })
    } finally {
      setLayoutBusy(false)
    }
  }

  async function createVersion() {
    if (!page.data || versioning) return
    setNotice(null)
    setVersioning(true)
    try {
      const version = await api.createDocVersion(docId, page.data.revisionNo)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) }),
      ])
      setNotice(t('docs.version.created', { no: String(version.versionNo) }))
    } catch (error) {
      if (isApiError(error) && error.status === 422 && error.code === 'doc_version_unchanged') setNotice(t('docs.version.unchanged'))
      else if (isApiError(error) && error.status === 409) {
        setNotice(t('docs.version.conflict'))
        void queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) })
      } else setNotice(t('docs.version.error'))
    } finally {
      setVersioning(false)
    }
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

  if (page.isPending && !refused) return <p className="hint doc-page" role="status">{t('loading')}</p>
  // A page that was read stays on screen when a later read fails for a passing reason (the network, the server); one the
  // person may no longer read (deleted, access taken away) is never shown from what was cached.
  if (refused || page.data === undefined) {
    // M53/SI-04: access ended (or the page went) while the person may have been writing. Their own draft, kept in this
    // browser, is shown read-only to copy; of the page itself nothing more (its saved title included) is shown.
    const own = refused && viewer ? ownEditDraft(viewer, docId) : null
    if (own) {
      const texts = [
        ...(changedTitle(own.title, own.baseTitle, lastRead) ? [{ part: 'title' as const, text: own.title, kept: true }] : []),
        { part: 'body' as const, text: own.markdown, kept: true },
      ]
      return (
        <div className="doc-page">
          <AccessEnded title={t('docs.unavailable.title')} body={t('docs.unavailable.ended')} texts={texts} />
        </div>
      )
    }
    return (
      <div className="doc-page">
        <EmptyState title={t('docs.unavailable.title')} body={refused ? t('docs.unavailable.body') : t('docs.loadError')} />
      </div>
    )
  }
  const data = page.data
  const user = session.data
  const localDraft = !editing ? (stored?.draft ?? null) : null
  const canEdit = data.rights.edit
  const trash = data.trash
  const versionLine =
    data.latestVersionNo === null
      ? t('docs.version.none')
      : `${t('docs.version.latest', { no: String(data.latestVersionNo) })} · ${data.hasUnversionedChanges ? t('docs.version.pending') : t('docs.version.upToDate')}`

  return (
    <article className={data.fullWidth === true ? 'doc-page is-wide' : 'doc-page'}>
      <div ref={topbar} className={editing ? 'doc-topbar is-editing' : 'doc-topbar'}>
        <DocCrumb workspaceId={workspaceId} docId={data.id} parentId={data.parentId} scopeProjectId={scopeProjectId} title={(editing ? titleDraft : data.title) || t('docs.untitled')} />
        {editing ? (
          <>
            <span id="doc-edit-status" role={problem !== null && problem !== 'markers' ? 'alert' : 'status'} className={['doc-status', titleDraft.trim() && problem === null && uploads.failed === 0 ? '' : 'is-warning'].filter(Boolean).join(' ')}>
              {!titleDraft.trim() ? t('docs.save.needsTitle') : saving ? t('docs.edit.savingStatus') : problem !== null && problem !== 'markers' ? t('docs.edit.failedStatus') : uploads.failed > 0 ? t('composer.failedBlocksSave') : dirty ? t('docs.edit.unsaved') : <SavedAt text={t('docs.edit.savedAt', { time: SAVED_AT_MARK })} time={formatMessageTime(data.updatedAt, locale)} />}
            </span>
            <span className="doc-actions">
              <Button variant="ghost" onClick={finish} disabled={saving}>{t('docs.edit.finish')}</Button>
              {/* A press keeps the focus in the text, so the writing goes on where it was (M39). */}
              <Button onMouseDown={(event) => event.preventDefault()} onClick={() => void save()} disabled={!canSave} title={titleDraft.trim() ? undefined : t('docs.save.needsTitle')}>{saving ? t('docs.saving') : problem === 'error' ? t('docs.save.retry') : t('docs.save')}</Button>
              {canEdit ? (
                <Popover label={t('docs.more')} icon={<MoreIcon />} iconOnly align="end">
                  {(close) => <div className="menu-list"><LayoutToggle wide={data.fullWidth === true} busy={layoutBusy} onChange={(next) => { close(); void changeLayout(next) }} /></div>}
                </Popover>
              ) : null}
            </span>
          </>
        ) : (
          <span className="doc-actions">
            <Button
              variant="ghost"
              aria-expanded={asideAsSheet ? asideSheetOpen : !asideCollapsed}
              aria-controls="doc-aside"
              title={asideAsSheet ? t('docs.aside.show') : asideCollapsed ? t('docs.aside.show') : t('docs.aside.hide')}
              onClick={() => (asideAsSheet ? setAsideSheetOpen(true) : setAsideCollapsed(!asideCollapsed))}
            >
              {asideAsSheet || asideCollapsed ? t('docs.aside.show') : t('docs.aside.hide')}
            </Button>
            {trash ? null : <FavoriteButton workspaceId={workspaceId} kind="DOC" targetId={data.id} />}
            {trash ? null : <Button variant="secondary" onClick={() => setAccessOpen(true)}>{t('docs.access.open')}</Button>}
            <Button variant="secondary" onClick={() => setHistoryOpen(true)}>{t('docs.history')}</Button>
            {canEdit ? (
              <Button variant="secondary" disabled={!data.hasUnversionedChanges || !data.title.trim() || versioning} onClick={() => void createVersion()}>{t('docs.version.create')}</Button>
            ) : null}
            {canEdit ? <Button data-doc-edit onClick={() => void beginEdit()}>{t('docs.edit')}</Button> : null}
            {trash ? null : <Popover label={t('docs.more')} icon={<MoreIcon />} iconOnly align="end">
              {(close) => (
                <div className="menu-list">
                  <DocPlaceEntries workspaceId={workspaceId} page={data} close={close} onAction={setPlaceAction} />
                  {canEdit ? <LayoutToggle wide={data.fullWidth === true} busy={layoutBusy} onChange={(next) => { close(); void changeLayout(next) }} /> : null}
                  <button type="button" onClick={() => { close(); setTemplateName(data.title); setTemplateOpen(true) }}>{t('docs.template.save')}</button>
                  <DocDeleteEntry page={data} close={close} onAction={setPlaceAction} />
                </div>
              )}
            </Popover>}
          </span>
        )}
      </div>
      <div className="doc-body">
      <div className="doc-column">
      <div className="doc-head">
        {data.visibility === 'RESTRICTED' ? <span role="img" aria-label={t('docs.restricted')}>🔒</span> : null}
        {editing ? (
          <CountedInput
            limit={DOC_TITLE_MAX}
            className="doc-title-input"
            aria-label={t('docs.title')}
            aria-invalid={!titleDraft.trim()}
            aria-describedby="doc-edit-status"
            autoFocus={!editing.title}
            placeholder={t('docs.title.placeholder')}
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
          />
        ) : (
          <h1 className={['doc-title', data.title ? '' : 'is-untitled'].filter(Boolean).join(' ')}>{data.title || t('docs.untitled')}</h1>
        )}
      </div>
      {editing ? null : (
        <div className="doc-head">
          <span className="doc-meta">
            <span className="doc-badge" title={t('docs.access.visibility')}>{t('docs.access.visibility')}: {sharedWith}</span>
            <span className="doc-status">{versionLine}</span>
          </span>
        </div>
      )}
      {editing && problem === 'conflict' && latest ? (
        <DocConflict
          mine={draft}
          latest={latest.contentMd}
          savedBy={savedByName}
          savedAt={savedAtText}
          again={conflictAgain}
          tooDifferent={tooDifferent}
          busy={resolving}
          onApply={reapply}
          // Dropping what I wrote is said by the button and asked once more (M63).
          onDiscard={() => setDiscardMineOpen(true)}
          onOverwrite={() => setOverwriteOpen(true)}
          // My draft stays on its old base: the next save asks again instead of overwriting.
          onKeep={() => setProblem(null)}
        />
      ) : null}
      {problem === 'markers' ? <p className="doc-banner is-danger" role="alert">{t('docs.conflict.markersLeft')}</p> : null}
      {problem === 'invalid' ? <p className="doc-banner is-danger" role="alert">{t('docs.save.invalid')}</p> : null}
      {movedByOther ? (
        <p className="doc-move-notice" role="status">
          {t('docs.move.byOther', { where: movedProject(data.projectId) })}
          {data.parentId ? ` ${t('docs.move.byOtherUnder', { parent: placeTree.data?.find((node) => node.id === data.parentId)?.title || t('docs.untitled') })}` : ''}
          {' '}<button type="button" className="link-button" onClick={() => setMovedByOther(false)}>{t('docs.move.byOtherDismiss')}</button>
        </p>
      ) : null}
      {scopeProjectId !== undefined && (data.projectId ?? '') !== scopeProjectId ? (
        <p className="doc-move-notice" role="status">
          {t('docs.move.openedElsewhere')}
          {/* The project's own Docs only for someone in that project; otherwise the page opens among all documents. */}
          <Link to={data.projectId && space.data?.projects.some((project) => project.id === data.projectId) ? `/w/${workspaceId}/projects/${data.projectId}/docs?doc=${data.id}` : `/w/${workspaceId}/docs?doc=${data.id}`}>{t('docs.move.openThere')}</Link>
        </p>
      ) : null}
      {draftUnavailable ? (
        <div className="doc-banner is-warning" role="alert">
          <p>{t('docs.edit.unavailableDraft')}</p>
          <Button variant="secondary" onClick={() => void beginEdit(true)}>{t('docs.edit.discardDraft')}</Button>
        </div>
      ) : null}
      {notice ? <p className="doc-banner" role="status">{notice}</p> : null}
      <div className="visually-hidden" role="status" data-doc-announce>{announcement}</div>
      {!editing && canEdit && localDraft ? (
        <div className="doc-banner is-warning" role="status" data-draft-tick={draftTick}>
          <p>{t(localDraft.baseRevision === data.revisionNo ? 'docs.edit.draftKept' : 'docs.edit.draftKeptStale', { time: formatMessageTime(new Date(localDraft.savedAt).toISOString(), locale) })}</p>
          <div className="doc-banner-actions">
            <Button variant="secondary" onClick={() => void beginEdit()}>{t('docs.edit.draftContinue')}</Button>
            <Button variant="ghost" onClick={() => {
              // Looked up again afterwards, whether or not it could be discarded.
              const done = viewer && stored?.tab != null && stored.raw !== null ? discardEditDraft(viewer, docId, stored.tab, stored.raw) : Promise.resolve(false)
              void done.then(() => setDraftTick((n) => n + 1))
            }}>{t('docs.edit.draftDiscard')}</Button>
          </div>
        </div>
      ) : null}
      {!data.title.trim() && !editing ? <p className="doc-banner is-warning" role="status">{t('docs.untitled.notice')}</p> : null}
      {trash ? (
        <TrashBanner page={data} trash={trash} busy={restoreFlow.busy} onRestore={() => restoreFlow.restore({ id: data.id, title: data.title })} onPurge={() => purgeFlow.purge({ id: data.id, title: data.title })} />
      ) : !canEdit ? <p className="doc-banner">{t('docs.readOnly')}</p> : null}
      {!editing && canEdit && !savedMd.trim() ? (
        <EmptyState title={t('docs.empty.title')} body={t('docs.empty.body')}>
          <Button onClick={() => void beginEdit()}>{t('docs.empty.start')}</Button>
        </EmptyState>
      ) : null}
      {!editing && !canEdit && !savedMd.trim() ? <EmptyState title={t('docs.empty.title')} body={t('docs.empty.readerBody')} /> : null}
      {editing && canEdit ? (
        <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
          <DocEditor
            key={editing.seed}
            docId={docId}
            workspaceId={workspaceId}
            value={draft}
            onChange={changeDraft}
            marks={markers}
            invalidateOffers={problem === 'conflict'}
            autoFocus={editing.title.trim().length > 0}
            // Writing goes on while a save is on its way: what was sent becomes the saved state, later typing stays unsaved (M39).
            onSubmit={() => { if (canSave) void save(true) }}
            initialCaret={editing.caret}
            onCancel={finish}
            onUploadsChange={setUploads}
          />
        </Suspense>
      ) : (
        <div className="doc-content" ref={contentRef} tabIndex={-1}><DocMarkdown workspaceId={workspaceId} source={savedMd} context="document" headingIdPrefix={headingPrefix} /></div>
      )}
      {editing ? null : <DocSelectionTicket containerRef={contentRef} onCreate={(text) => void makeTicket({ selection: text })} />}
      {user && !trash ? (
        <DocComments workspaceId={workspaceId} docId={docId} userId={user.id} canManage={data.myRole === 'MANAGER'} refreshTick={0} targetCommentId={target?.comment ?? null} onMakeTicket={editing ? undefined : (comment) => makeTicket({ comment })} />
      ) : null}
      </div>
      {editing || asideCollapsed || asideAsSheet ? null : <DocAside items={headings} page={data} workspaceId={workspaceId} sharedWith={sharedWith} locale={locale} onClose={() => setAsideCollapsed(true)} />}
      <Sheet open={!editing && asideAsSheet && asideSheetOpen} title={t('docs.aside.info')} onClose={() => setAsideSheetOpen(false)}>
        <DocAside items={headings} page={data} workspaceId={workspaceId} sharedWith={sharedWith} locale={locale} inSheet onNavigate={() => setAsideSheetOpen(false)} />
      </Sheet>
      </div>
      {restoreFlow.dialogs}
      {purgeFlow.dialogs}
      <DocAccessDialog open={accessOpen} page={data} workspaceId={workspaceId} onClose={() => setAccessOpen(false)} />
      <DocHistoryDialog
        open={historyOpen}
        page={data}
        workspaceId={workspaceId}
        onClose={() => setHistoryOpen(false)}
        onRestore={canEdit ? restore : undefined}
        restoreBlocked={editing !== null}
      />
      {/* Mounted only while there is something to lose: a router has room for one blocker, and the Ticket form beside a Doc has its own. */}
      {dirty ? <UnsavedBlocker kept active onSave={save} /> : null}
      <Dialog open={discardMineOpen && latest !== null} title={t('docs.conflict.discardTitle')} onClose={() => setDiscardMineOpen(false)}>
        <p>{t('docs.conflict.discardBody', { name: savedByName })}</p>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setDiscardMineOpen(false)}>{t('docs.cancel')}</Button>
          <Button variant="danger" onClick={() => void discardMine()}>{t('docs.conflict.discardConfirm')}</Button>
        </div>
      </Dialog>
      <Dialog open={overwriteOpen && latest !== null} title={t('docs.conflict.overwriteTitle')} onClose={() => setOverwriteOpen(false)}>
        <p>{t('docs.conflict.overwriteBody', { name: savedByName, time: savedAtText })}</p>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setOverwriteOpen(false)}>{t('docs.cancel')}</Button>
          <Button variant="danger" disabled={resolving} onClick={() => void overwrite()}>{t('docs.conflict.overwriteConfirm')}</Button>
        </div>
      </Dialog>
      <Dialog open={discardOpen} title={t('docs.edit.finish.title')} onClose={() => setDiscardOpen(false)}>
        <p>{t('docs.edit.finish.body')}</p>
        {uploads.failed > 0 ? <p className="board-error">{t('composer.failedBlocksSave')}</p> : null}
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setDiscardOpen(false)}>{t('docs.edit.keep')}</Button>
          <Button variant="secondary" onClick={leaveEditing}>{t('docs.edit.discardAndLeave')}</Button>
          <Button onClick={() => void saveAndFinish()} disabled={!canSave}>{t('docs.edit.saveAndFinish')}</Button>
        </div>
      </Dialog>
      <TypedDialog open={templateOpen} title={t('docs.template.save')} onClose={() => setTemplateOpen(false)} presentation="full">
        <form
          onSubmit={(event) => {
            event.preventDefault()
            void saveAsTemplate()
          }}
        >
        <label className="field">
          <span>{t('docs.template.name')}</span>
          <CountedInput value={templateName} limit={TEMPLATE_NAME_MAX} onChange={(event) => setTemplateName(event.target.value)} />
        </label>
        <p className="hint">{t('docs.template.hint')}</p>
        {data.visibility === 'RESTRICTED' ? <p className="doc-banner is-warning" role="note">{t('docs.template.restricted')}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="ghost" onClick={() => setTemplateOpen(false)}>{t('docs.cancel')}</Button>
          <Button type="submit" disabled={!templateName.trim() || shortLength(templateName) > TEMPLATE_NAME_MAX}>{t('docs.template.create')}</Button>
        </div>
        </form>
      </TypedDialog>
      <DocPlaceDialogs workspaceId={workspaceId} page={data} scopeProjectId={scopeProjectId} action={placeAction} onDone={() => setPlaceAction(null)} />
    </article>
  )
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

/** The "Full width" menu item: a check item, on while the page is shown across the whole space between the panels. */
function LayoutToggle({ wide, busy, onChange }: { wide: boolean; busy: boolean; onChange: (next: boolean) => void }) {
  const { t } = useI18n()
  return (
    <button type="button" role="menuitemcheckbox" aria-checked={wide} className="doc-layout-toggle" disabled={busy} onClick={() => onChange(!wide)}>
      {t('docs.layout.fullWidth')}
      {/* The mark goes at the end, so the item's text begins where the others' do (X2-06). */}
      <span className="doc-layout-check" aria-hidden="true">{wide ? '✓' : ''}</span>
    </button>
  )
}

/** The right column of frame 3.1: the outline and what the page says about itself. */
function DocAside({ items, page, workspaceId, sharedWith, locale, inSheet = false, onNavigate, onClose }: { items: HeadingEntry[]; page: DocPage; workspaceId: string; sharedWith: string; locale: string; inSheet?: boolean; onNavigate?: () => void; onClose?: () => void }) {
  const { t } = useI18n()
  const people = useQuery(queries.people(workspaceId))
  const author = people.data?.find((person) => person.userId === page.createdBy)?.displayName
  const content = (
    <>
      {items.length > 0 ? (
        <section>
          <h2>{t('docs.aside.outline')}</h2>
          <ul className="doc-outline">
            {items.map((item) => (
              <li key={item.id} style={{ paddingInlineStart: `${String((item.level - 1) * 12)}px` }}>
                <button type="button" onClick={() => { onNavigate?.(); const heading = document.getElementById(item.id); if (heading) scrollToHeading(heading) }}>{item.text}</button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {page.trash ? null : <DocBackrefs docId={page.id} workspaceId={workspaceId} />}
      <section>
        <h2>{t('docs.aside.info')}</h2>
        <dl className="doc-facts">
          {author ? <div><dt>{t('docs.aside.author')}</dt><dd>{author}</dd></div> : null}
          <div><dt>{t('docs.aside.updated')}</dt><dd>{formatMessageTime(page.updatedAt, locale)}</dd></div>
          <div><dt>{t('docs.access.visibility')}</dt><dd>{sharedWith}</dd></div>
        </dl>
      </section>
    </>
  )
  if (inSheet) return <aside id="doc-aside" className="doc-aside is-sheet" aria-label={t('docs.aside.info')}>{content}</aside>
  // Beside the page the panel is as wide as the person drags it (PFI-089); dragged past its narrowest it folds away (PFI-086).
  return (
    <ResizablePanel
      id="doc-aside"
      className="doc-aside"
      ariaLabel={t('docs.aside.info')}
      label={t('docs.aside.resize')}
      resetLabel={t('layout.resetWidth')}
      name="docInfo"
      min={DOC_ASIDE_MIN}
      max={DOC_ASIDE_MAX}
      fallback={DOC_ASIDE_DEFAULT}
      room={docAsideRoom}
      onClose={onClose}
    >
      {content}
    </ResizablePanel>
  )
}

/** The info panel's widths (CSS px): 280 as before, at least the facts' label and value, at most a third of a wide window. */
const DOC_ASIDE_MIN = 224
const DOC_ASIDE_DEFAULT = 280
const DOC_ASIDE_MAX = 480
const docAsideRoom = () => Math.round(window.innerWidth / 3)
