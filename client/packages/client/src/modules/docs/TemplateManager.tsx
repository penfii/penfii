import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from 'react'
import { ShortLeaveGuard } from '../../ui/ShortLeaveGuard'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocTemplate, DocTemplateDetail } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog, Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { queryKeys } from '../../data/queryKeys'
import { useSession } from '../identity/useSession'
import { useWorkspaceRole } from '../spaces/useWorkspaceRole'
import { focusFirstOver } from '../../ui/countedInput'
import { focusIsLost } from '../../design/focusMain'
import { TEMPLATE_NAME_MAX } from '../../ui/fieldLimits'
import { mergeUnits, useVersionedDraft, type Merge, type Versioned } from '../../app/useVersionedDraft'
import { AccessEnded } from '../../ui/AccessEnded'
import { DraftNotice } from '../../ui/DraftNotice'
import { useTextMerge } from '../markdown-editor/textDraft'
import { QueryError } from '../../ui/QueryError'
import { noAnswer } from '../../ui/lostAnswer'

// The editor and its Markdown parser load when a template is edited, not with the Doc home (bundle budget, M8).
const DocEditor = lazy(() => import('./DocEditor'))

/** The creator of a template, or an owner or admin of the Workspace, may change or delete it (as the server checks). */
export function mayChangeTemplate(template: DocTemplate, userId: string | undefined, role: string | undefined): boolean {
  return (userId !== undefined && template.createdBy === userId) || role === 'OWNER' || role === 'ADMIN'
}

type Failure = 'conflict' | 'forbidden' | 'gone' | 'invalid' | 'lost' | 'other'

function failureOf(error: unknown): Failure {
  if (noAnswer(error)) return 'lost'
  if (!isApiError(error)) return 'other'
  if (error.status === 409) return 'conflict'
  if (error.status === 403) return 'forbidden'
  if (error.status === 404) return 'gone'
  if (error.status === 400 || error.status === 422) return 'invalid'
  return 'other'
}

type Edited = { name: string; contentMd: string }

const versioned = (template: DocTemplateDetail): Versioned<Edited> => ({ value: { name: template.name, contentMd: template.contentMd }, version: template.version ?? 1 })

const mergeName = mergeUnits<Edited>([{ key: 'name', pick: (form) => form.name, put: (into, from) => ({ ...into, name: from.name }) }])

/**
 * Edits one template: its name and its text, in the editor of a Doc. Saving names the version the editing
 * started from, so an edit never overwrites someone else's; on a conflict the person's text stays and they choose.
 * Leaving with changes asks first.
 */
function TemplateEditor({ workspaceId, templateId, onDone, leaveRef }: { workspaceId: string; templateId: string; onDone: (saved: boolean) => void; leaveRef: RefObject<(() => void) | null> }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const detail = useQuery({ ...queries.docTemplate(workspaceId, templateId), staleTime: 0 })
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [leaving, setLeaving] = useState(false)
  const loaded = detail.data
  const textMerge = useTextMerge()
  // The name is one item; the text merges line by line, as a comment does.
  const merge: Merge<Edited> = (base, mine, latest) => {
    const named = mergeName(base, mine, latest)
    return { merged: { ...named.merged, contentMd: textMerge.text(base.contentMd, mine.contentMd, latest.contentMd).merged }, both: named.both }
  }
  const form = useVersionedDraft<Edited>({ id: templateId, latest: loaded ? { ...versioned(loaded), readAt: detail.dataUpdatedAt } : undefined, error: detail.error, merge })
  const currentName = form.value?.name ?? ''
  const currentText = form.value?.contentMd ?? ''
  const dirty = form.dirty
  const unsettled = textMerge.marked(currentText)
  const askLeave = () => (dirty ? setLeaving(true) : onDone(false))
  useEffect(() => {
    leaveRef.current = askLeave
    return () => { leaveRef.current = null }
  })
  const leaveBox = useRef<HTMLDivElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => { if (leaving) leaveBox.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [leaving])
  // The editor takes the place of the list and of the button that opened it: the keyboard starts at the name.
  const shown = Boolean(form.value)
  useEffect(() => { if (shown && focusIsLost()) nameInput.current?.focus() }, [shown])
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.docTemplate(workspaceId, templateId) }),
  ])

  async function save() {
    const sent = form.value
    const from = form.baseValue
    if (!sent || !from || busy || form.applying || unsettled || !sent.name.trim()) return
    if (focusFirstOver(nameInput.current?.form)) return
    setBusy(true)
    setFailure(null)
    try {
      const body: { name?: string; contentMd?: string; expectedVersion: number } = { expectedVersion: form.baseVersion }
      if (sent.name !== from.name) body.name = sent.name.trim()
      if (sent.contentMd !== from.contentMd) body.contentMd = sent.contentMd
      if (body.name !== undefined || body.contentMd !== undefined) await api.updateDocTemplate(workspaceId, templateId, body)
      await refresh()
      onDone(true)
    } catch (error) {
      const reason = failureOf(error)
      if (reason === 'conflict') form.conflict()
      else setFailure(reason)
      // A template that is gone or no longer the person's to change is shown as it is now; their text stays in the form.
      if (reason === 'gone' || reason === 'forbidden') void queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) })
    } finally {
      setBusy(false)
    }
  }

  async function reread() {
    const latest = versioned((await detail.refetch({ throwOnError: true })).data!)
    // Discarding shows the latest as it is, and applying merges again: what an earlier merge left out no longer applies.
    textMerge.dropped.current = 0
    return latest
  }

  // Deleted, or no longer the person's to see: nothing of the template, only what they had changed.
  if (form.closed && detail.dataUpdatedAt > 0) {
    const lost = form.lost
    return (
      <>
        <AccessEnded
          title={t('docs.template.gone')}
          body={t('draft.gone.body')}
          texts={[
            ...(lost && lost.value.name !== lost.base.name ? [{ part: 'name' as const, text: lost.value.name }] : []),
            ...(lost && lost.value.contentMd !== lost.base.contentMd ? [{ part: 'body' as const, text: lost.value.contentMd }] : []),
          ]}
        />
        <div className="dialog-actions"><Button variant="ghost" onClick={() => onDone(false)}>{t('docs.template.back')}</Button></div>
      </>
    )
  }
  if (!loaded || !form.value) {
    if (!detail.isError) return <p className="hint" role="status">{t('docs.move.checking')}</p>
    return (
      <>
        <p className="board-error" role="alert">{failureOf(detail.error) === 'gone' ? t('docs.template.gone') : t('docs.template.loadFailed')}</p>
        <div className="dialog-actions"><Button variant="ghost" onClick={() => onDone(false)}>{t('docs.template.back')}</Button></div>
      </>
    )
  }
  return (
    <form
      className="doc-template-edit"
      onSubmit={(event) => {
        event.preventDefault()
        void save()
      }}
    >
      {dirty ? <ShortLeaveGuard active /> : null}
      <Field label={t('docs.template.name')} limit={{ value: currentName, max: TEMPLATE_NAME_MAX }}>
        <input ref={nameInput} required value={currentName} aria-invalid={!currentName.trim()} onChange={(event) => form.edit((value) => ({ ...value, name: event.target.value }))} />
      </Field>
      <Suspense fallback={<p className="hint">{t('docs.move.checking')}</p>}>
        <DocEditor
          workspaceId={workspaceId}
          label={t('docs.template.content')}
          noFiles={t('docs.template.noFiles')}
          value={currentText}
          onChange={(next) => form.edit((value) => ({ ...value, contentMd: next }))}
          onSubmit={() => void save()}
          onCancel={askLeave}
          disabled={busy || form.applying}
        />
      </Suspense>
      <p className="hint">{t('docs.template.editHint')}</p>
      {textMerge.dropped.current > 0 ? <p className="board-error" role="alert">{t('draft.dropped', { count: textMerge.dropped.current })}</p> : null}
      <DraftNotice draft={form} reread={reread} readFailed={detail.isError} describe={(_key, latest) => ({ name: t('docs.template.name'), latest: latest.name })} />
      {leaving ? (
        <div ref={leaveBox} className="doc-template-leave" role="group" aria-label={t('docs.template.leaveTitle')}>
          <p>{t('docs.template.leaveBody')}</p>
          <div className="dialog-actions">
            <Button type="button" variant="secondary" onClick={() => setLeaving(false)}>{t('docs.template.keepEditing')}</Button>
            <Button type="button" variant="ghost" onClick={() => onDone(false)}>{t('docs.template.discard')}</Button>
          </div>
        </div>
      ) : (
        <div className="dialog-actions">
          {failure ? <p className="board-error" role="alert">{failure === 'lost' ? t('lost.save') : t(`docs.template.failed.${failure}` as 'docs.template.failed.other')}</p> : null}
          <Button type="button" variant="ghost" onClick={askLeave}>{t('docs.cancel')}</Button>
          <Button type="submit" disabled={busy || form.applying || unsettled || !currentName.trim() || failure === 'forbidden' || failure === 'gone'}>{t('docs.template.saveChanges')}</Button>
        </div>
      )}
    </form>
  )
}

/**
 * The templates of the Workspace: anyone starts a page from one; the person who made one, or an owner or admin, also
 * edits or deletes it (M33). Deleting asks first and does not touch pages made from it.
 */
export function TemplateManager({ workspaceId, open, onClose, onUse }: { workspaceId: string; open: boolean; onClose: () => void; onUse: (template: DocTemplate) => void }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const userId = useSession().data?.id
  const role = useWorkspaceRole(workspaceId)
  const templates = useQuery({ ...queries.docTemplates(workspaceId), enabled: open })
  const [editing, setEditing] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<DocTemplate | null>(null)
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const leaveEditor = useRef<(() => void) | null>(null)
  // Where the keyboard goes once a deleted template has left the list: the next one, else the one before.
  const [after, setAfter] = useState<{ gone: string; next: string | null } | null>(null)
  // Back from the editor, the keyboard is where it was: the edit button of that template.
  const edited = useRef<string | null>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const closeRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!after || templates.data?.some((item) => item.id === after.gone)) return
    setAfter(null)
    const row = after.next ? listRef.current?.querySelector<HTMLElement>(`[data-template="${after.next}"] button`) : null
    ;(row ?? closeRef.current?.querySelector<HTMLElement>('button'))?.focus()
  }, [after, templates.data])
  useEffect(() => {
    if (editing) {
      edited.current = editing
      return
    }
    const row = edited.current ? listRef.current?.querySelector<HTMLElement>(`[data-template="${edited.current}"] [data-edit]`) : null
    edited.current = null
    if (row && focusIsLost()) row.focus()
  }, [editing])
  useEffect(() => {
    if (!open) {
      edited.current = null
      setEditing(null)
      setDeleting(null)
      setNote(null)
    }
  }, [open])

  async function remove(template: DocTemplate) {
    const ids = templates.data?.map((item) => item.id) ?? []
    const at = ids.indexOf(template.id)
    setBusy(true)
    try {
      await api.deleteDocTemplate(workspaceId, template.id)
      setNote({ text: t('docs.template.deleted', { name: template.name }), error: false })
      setAfter({ gone: template.id, next: ids[at + 1] ?? ids[at - 1] ?? null })
    } catch (error) {
      const reason = failureOf(error)
      setNote({ text: reason === 'gone' ? t('docs.template.gone') : reason === 'forbidden' ? t('docs.template.failed.forbidden') : t(reason === 'lost' ? 'lost.done' : 'docs.template.deleteFailed'), error: true })
    } finally {
      setBusy(false)
      setDeleting(null)
      await queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) })
    }
  }

  const editingName = templates.data?.find((item) => item.id === editing)?.name
  return (
    <Dialog open={open} title={editing ? t('docs.template.editTitle', { name: editingName ?? '' }) : t('docs.template.manage')} onClose={() => (editing && leaveEditor.current ? leaveEditor.current() : onClose())} presentation="full">
      {editing ? (
        <TemplateEditor
          key={editing}
          workspaceId={workspaceId}
          templateId={editing}
          leaveRef={leaveEditor}
          onDone={(saved) => {
            setEditing(null)
            if (saved) setNote({ text: t('docs.template.saved'), error: false })
          }}
        />
      ) : (
        <>
          {note ? <p className={note.error ? 'board-error' : 'hint'} role={note.error ? 'alert' : 'status'}>{note.text}</p> : null}
          {templates.isPending ? <p className="hint" role="status">{t('docs.move.checking')}</p> : null}
          {templates.isError ? <QueryError query={templates} message={t('docs.template.loadFailed')} compact /> : null}
          {templates.data && templates.data.length === 0 ? <p className="hint">{t('docs.template.none')}</p> : null}
          <ul ref={listRef} className="doc-home-list doc-template-list">
            {templates.data?.map((template) => {
              const mine = mayChangeTemplate(template, userId, role)
              return (
                <li key={template.id} data-template={template.id}>
                  <strong>{template.name}</strong>
                  <span className="doc-template-actions">
                    <Button variant="secondary" onClick={() => onUse(template)}>{t('docs.template.useShort')}</Button>
                    {mine ? <Button variant="ghost" data-edit aria-label={t('docs.template.editNamed', { name: template.name })} onClick={() => { setNote(null); setEditing(template.id) }}>{t('docs.template.edit')}</Button> : null}
                    {mine ? <Button variant="ghost" aria-label={t('docs.template.deleteNamed', { name: template.name })} onClick={() => { setNote(null); setDeleting(template) }}>{t('docs.template.delete')}</Button> : null}
                  </span>
                </li>
              )
            })}
          </ul>
          {templates.data && templates.data.length > 0 && !templates.data.some((item) => mayChangeTemplate(item, userId, role)) ? (
            <p className="hint">{t('docs.template.whoChanges')}</p>
          ) : null}
          <p className="hint">{t('docs.template.howToMake')}</p>
          <div ref={closeRef} className="dialog-actions"><Button variant="ghost" onClick={onClose}>{t('docs.template.close')}</Button></div>
        </>
      )}
      <Dialog open={deleting !== null} title={t('docs.template.deleteTitle')} onClose={() => setDeleting(null)}>
        <p>{t('docs.template.deleteBody', { name: deleting?.name ?? '' })}</p>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={() => setDeleting(null)}>{t('docs.cancel')}</Button>
          <Button variant="danger" disabled={busy} onClick={() => { if (deleting) void remove(deleting) }}>{t('docs.template.delete')}</Button>
        </div>
      </Dialog>
    </Dialog>
  )
}
