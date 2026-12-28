import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import { api } from '../../api'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { retryCancelledRead } from '../../data/queryRead'
import { formatMessageTime } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { hasMarkers, markedParts, type MergeLabels } from '../markdown-editor/mergeText'
import { carryRestricted, reapplyKeepingRestricted } from '../markdown-editor/restrictedMerge'
import type { useDocEditSession } from './useDocEditSession'
import type { useOtherSave } from './useOtherSave'

/**
 * Settling a draft with what someone else saved meanwhile (M51): re-apply, drop mine or overwrite, and what is said
 * about the parts left marked.
 */
export function useDocConflict({ workspaceId, docId, session, other, setNotice }: {
  workspaceId: string
  docId: string
  session: ReturnType<typeof useDocEditSession>
  other: ReturnType<typeof useOtherSave>
  setNotice: (text: string | null) => void
}) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const { editing, setEditing, titleDraft, setTitleDraft, draft, setDraft, setUploads, setProblem, markers, setMarkers, openingNow, seed, save } = session
  const { latest, setLatest, setConflictAgain, setTooDifferent, loadLatest } = other
  const [discardMineOpen, setDiscardMineOpen] = useState(false)
  const [overwriteOpen, setOverwriteOpen] = useState(false)
  // Why the last overwrite did not happen, said in its question; a question asked again starts without it.
  const [overwriteFailed, setOverwriteFailed] = useState(false)
  function askOverwrite(open: boolean) {
    setOverwriteFailed(false)
    setOverwriteOpen(open)
  }
  const [resolving, setResolving] = useState(false)
  const people = useQuery({ ...queries.people(workspaceId), enabled: latest !== null })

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
      merged.dropped > 0 ? t('docs.conflict.refsDropped', { count: merged.dropped }) : '',
      titleClash ? t('docs.conflict.titleKept', { name: savedByName, theirs: latest.title }) : '',
    ].filter(Boolean)
    setNotice(notes.length > 0 ? notes.join(' ') : null)
    // The caret goes to the first marked part (the new editor opens there, with the focus); the bar under the tools says how many.
    if (merged.conflicts > 0) say(t('docs.conflict.reapplied', { count: merged.conflicts }))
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
    setOverwriteFailed(false)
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
            setOverwriteFailed(true)
            setNotice(t('docs.conflict.overwriteError'))
            return
          }
        }
      }
      setOverwriteOpen(false)
      // My text replaces the latest: its hidden references go as tokens of the latest; one the latest no longer has is said.
      const carried = carryRestricted(editing?.baseMd ?? '', draft, latest.contentMd)
      const carry = (written: string) => carryRestricted(editing?.baseMd ?? '', written, latest.contentMd).text
      if (await save(false, { revisionNo: latest.revisionNo, text: carried.text, carry })) {
        if (carried.dropped > 0) setNotice(t('docs.conflict.refsDropped', { count: carried.dropped }))
        void queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) })
      }
    } finally {
      setResolving(false)
    }
  }

  return { latest, conflictAgain: other.conflictAgain, tooDifferent: other.tooDifferent, discardMineOpen, setDiscardMineOpen, overwriteOpen, askOverwrite, overwriteFailed, resolving, discardMine, savedByName, savedAtText, reapply, announcement, changeDraft, overwrite }
}
