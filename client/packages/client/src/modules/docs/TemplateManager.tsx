import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocTemplate } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog, Field } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../queries'
import { hasFreshQueryResult } from '../../queryRead'
import { queryKeys } from '../../queryKeys'
import { useSession } from '../identity/useSession'
import { useWorkspaceRole } from '../spaces/useWorkspaceRole'
import { focusFirstOver } from '../../ui/countedInput'
import { TEMPLATE_NAME_MAX } from '../../ui/fieldLimits'

// The editor and its Markdown parser load when a template is edited, not with the Doc home (bundle budget, M8).
const DocEditor = lazy(() => import('./DocEditor'))

/** The creator of a template, or an owner or admin of the Workspace, may change or delete it (as the server checks). */
export function mayChangeTemplate(template: DocTemplate, userId: string | undefined, role: string | undefined): boolean {
  return (userId !== undefined && template.createdBy === userId) || role === 'OWNER' || role === 'ADMIN'
}

type Failure = 'conflict' | 'forbidden' | 'gone' | 'invalid' | 'other'

function failureOf(error: unknown): Failure {
  if (!isApiError(error)) return 'other'
  if (error.status === 409) return 'conflict'
  if (error.status === 403) return 'forbidden'
  if (error.status === 404) return 'gone'
  if (error.status === 400 || error.status === 422) return 'invalid'
  return 'other'
}

/**
 * Edits one template: its name and its text, in the editor of a Doc. Saving names the version that was opened, so an
 * edit never overwrites someone else's; on a conflict the person's text stays and they choose to load the latest.
 * Leaving with changes asks first.
 */
function TemplateEditor({ workspaceId, templateId, onDone, leaveRef }: { workspaceId: string; templateId: string; onDone: (saved: boolean) => void; leaveRef: RefObject<(() => void) | null> }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const detail = useQuery({ ...queries.docTemplate(workspaceId, templateId), staleTime: 0 })
  const [name, setName] = useState<string | null>(null)
  const [text, setText] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [leaving, setLeaving] = useState(false)
  const loaded = detail.data
  const currentName = name ?? loaded?.name ?? ''
  const currentText = text ?? loaded?.contentMd ?? ''
  const dirty = loaded !== undefined && (currentName !== loaded.name || currentText !== loaded.contentMd)
  // Escape (in the text, or the dialog's own) and the close button leave the editor, not the dialog, and never drop
  // changes without asking (CC-28).
  const askLeave = () => (dirty ? setLeaving(true) : onDone(false))
  useEffect(() => {
    leaveRef.current = askLeave
    return () => { leaveRef.current = null }
  })
  const leaveBox = useRef<HTMLDivElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  useEffect(() => { if (leaving) leaveBox.current?.querySelector<HTMLButtonElement>('button')?.focus() }, [leaving])
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.docTemplate(workspaceId, templateId) }),
  ])

  async function save() {
    if (!loaded || busy || !currentName.trim()) return
    if (focusFirstOver(nameInput.current?.form)) return
    setBusy(true)
    setFailure(null)
    try {
      const body: { name?: string; contentMd?: string; expectedVersion: number } = { expectedVersion: loaded.version ?? 1 }
      if (currentName !== loaded.name) body.name = currentName.trim()
      if (currentText !== loaded.contentMd) body.contentMd = currentText
      if (body.name !== undefined || body.contentMd !== undefined) await api.updateDocTemplate(workspaceId, templateId, body)
      await refresh()
      onDone(true)
    } catch (error) {
      const reason = failureOf(error)
      setFailure(reason)
      // A template that is gone or no longer the person's to change is shown as it is now; their text stays in the form.
      if (reason === 'gone' || reason === 'forbidden') void queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) })
    } finally {
      setBusy(false)
    }
  }

  async function loadLatest() {
    const previousUpdatedAt = detail.dataUpdatedAt
    const refreshed = await detail.refetch({ cancelRefetch: false })
    if (!hasFreshQueryResult(refreshed, previousUpdatedAt)) {
      setFailure('conflict')
      return
    }
    setName(null)
    setText(null)
    setFailure(null)
  }

  if (detail.isPending) return <p className="hint" role="status">{t('docs.move.checking')}</p>
  if (detail.isError || !loaded) {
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
      <Field label={t('docs.template.name')} limit={{ value: currentName, max: TEMPLATE_NAME_MAX }}>
        <input ref={nameInput} required value={currentName} aria-invalid={!currentName.trim()} onChange={(event) => setName(event.target.value)} />
      </Field>
      <Suspense fallback={<p className="hint">{t('docs.move.checking')}</p>}>
        <DocEditor
          workspaceId={workspaceId}
          label={t('docs.template.content')}
          noFiles={t('docs.template.noFiles')}
          value={currentText}
          onChange={setText}
          onSubmit={() => void save()}
          onCancel={askLeave}
          disabled={busy}
        />
      </Suspense>
      <p className="hint">{t('docs.template.editHint')}</p>
      {failure ? (
        <div role="alert">
          <p className="board-error">{t(`docs.template.failed.${failure}` as 'docs.template.failed.other')}</p>
          {failure === 'conflict' ? <Button type="button" variant="secondary" onClick={() => void loadLatest()}>{t('docs.template.loadLatest')}</Button> : null}
        </div>
      ) : null}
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
          <Button type="button" variant="ghost" onClick={askLeave}>{t('docs.cancel')}</Button>
          <Button type="submit" disabled={busy || !currentName.trim() || failure === 'forbidden' || failure === 'gone'}>{t('docs.template.saveChanges')}</Button>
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
  useEffect(() => {
    if (!open) {
      setEditing(null)
      setDeleting(null)
      setNote(null)
    }
  }, [open])

  async function remove(template: DocTemplate) {
    setBusy(true)
    try {
      await api.deleteDocTemplate(workspaceId, template.id)
      setNote({ text: t('docs.template.deleted', { name: template.name }), error: false })
    } catch (error) {
      const reason = failureOf(error)
      setNote({ text: reason === 'gone' ? t('docs.template.gone') : reason === 'forbidden' ? t('docs.template.failed.forbidden') : t('docs.template.deleteFailed'), error: true })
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
          {templates.isError ? <p className="board-error" role="alert">{t('docs.template.loadFailed')}</p> : null}
          {templates.data && templates.data.length === 0 ? <p className="hint">{t('docs.template.none')}</p> : null}
          <ul className="doc-home-list doc-template-list">
            {templates.data?.map((template) => {
              const mine = mayChangeTemplate(template, userId, role)
              return (
                <li key={template.id}>
                  <strong>{template.name}</strong>
                  <span className="doc-template-actions">
                    <Button variant="secondary" onClick={() => onUse(template)}>{t('docs.template.useShort')}</Button>
                    {mine ? <Button variant="ghost" aria-label={t('docs.template.editNamed', { name: template.name })} onClick={() => { setNote(null); setEditing(template.id) }}>{t('docs.template.edit')}</Button> : null}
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
          <div className="dialog-actions"><Button variant="ghost" onClick={onClose}>{t('docs.template.close')}</Button></div>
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
