import { lazy, Suspense, useEffect, useState } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import { useQuery } from '@tanstack/react-query'
import { Button } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { ShareScopePicker, startScope, type ShareScope } from './ShareScopePicker'
import { DocPlaceField, useDocPlace, type DocPlace } from './DocPlaceField'
import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { DOC_TITLE_MAX } from '../../ui/fieldLimits'
import { QueryError } from '../../ui/QueryError'
import { noAnswer, useRetryKey } from '../../ui/lostAnswer'

// The template preview parses Markdown; the dialog is reached from the sidebar's page tree, so the parser loads with
// the first preview, not with every page (bundle budget, M8).
const DocMarkdown = lazy(() => import('./DocMarkdown').then((module) => ({ default: module.DocMarkdown })))


/**
 * A new page needs a title before it exists, and says who it is shared with: where it is made (a Project's
 * tab) does not decide that. `onCreate` throws to keep the dialog open with the error; it sends the key it is given, so that
 * pressing again after a lost answer does not make a second page.
 */
export function NewDocDialog({
  open,
  workspaceId,
  defaultTitle = '',
  templateId,
  suggestedProjectId = null,
  place = { projectId: null, underParent: false },
  onCreate,
  onClose,
}: {
  open: boolean
  workspaceId: string
  defaultTitle?: string
  /** The template the page is made from: its text is shown as a preview first. */
  templateId?: string
  /** The Project whose tab the page is made in: offered first when the person shares it with "a Project". */
  suggestedProjectId?: string | null
  /**
   * Where the page will sit in the tree: a Project's tab or under a parent page. Opened from neither, the person chooses
   * the place here, and sharing with a Project proposes that Project as the place (visible and changeable; area 3 item 2).
   */
  place?: DocPlace
  onCreate: (title: string, scope: ShareScope, placeProjectId: string | null, key: string) => Promise<void>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [title, setTitle] = useState(defaultTitle)
  const [scope, setScope] = useState<ShareScope>(() => startScope(suggestedProjectId))
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<false | 'docs.new.error' | 'lost.again'>(false)
  const { keyFor, forget } = useRetryKey()
  const placeState = useDocPlace(workspaceId, place, open)
  useEffect(() => {
    if (open) {
      forget()
      setTitle(defaultTitle)
      setScope(startScope(suggestedProjectId))
      placeState.reset()
      setFailed(false)
    }
  }, [open, defaultTitle, suggestedProjectId]) // eslint-disable-line react-hooks/exhaustive-deps

  function changeScope(next: ShareScope) {
    setScope(next)
    placeState.propose(next)
  }
  const trimmed = title.trim()
  const template = useQuery({ ...queries.docTemplate(workspaceId, templateId ?? ''), enabled: open && !!templateId })

  async function submit() {
    if (!trimmed || busy) return
    setBusy(true)
    setFailed(false)
    try {
      await onCreate(trimmed, scope, placeState.projectId, keyFor({ trimmed, scope, place: placeState.projectId }))
    } catch (cause) {
      setFailed(noAnswer(cause) ? 'lost.again' : 'docs.new.error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <TypedDialog open={open} title={t('docs.new.title')} onClose={onClose} presentation="full">
      <form className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          if (!focusFirstOver(event.currentTarget)) void submit()
        }}
      >
        <label className="field">
          <span>{t('docs.new.name')}</span>
          <CountedInput autoFocus required value={title} limit={DOC_TITLE_MAX} aria-invalid={!trimmed} onChange={(event) => setTitle(event.target.value)} />
        </label>
        {templateId ? (
          <section className="doc-template-preview" aria-label={t('docs.template.preview')}>
            <h3>{t('docs.template.preview')}</h3>
            {template.isPending ? <p className="hint">{t('docs.move.checking')}</p> : null}
            {template.isError ? <QueryError query={template} message={t('docs.template.previewError')} compact /> : null}
            {template.data && !template.data.contentMd.trim() ? <p className="hint">{t('docs.template.previewEmpty')}</p> : null}
            {template.data?.contentMd.trim() ? (
              <Suspense fallback={<p className="hint">{t('docs.move.checking')}</p>}>
                <DocMarkdown workspaceId={workspaceId} source={template.data.contentMd} context="document" headingIdPrefix="template-" />
              </Suspense>
            ) : null}
          </section>
        ) : null}
        <ShareScopePicker workspaceId={workspaceId} name="new-doc-scope" value={scope} onChange={changeScope} suggestedProjectId={suggestedProjectId} placeBeside />
        <DocPlaceField state={placeState} />
        <div className="dialog-actions">
          {failed ? <p className="board-error" role="alert">{t(failed)}</p> : null}
          <Button type="button" variant="ghost" onClick={onClose}>{t('docs.dismiss')}</Button>
          <Button type="submit" disabled={!trimmed || busy}>{t('docs.new.create')}</Button>
        </div>
      </form>
    </TypedDialog>
  )
}
