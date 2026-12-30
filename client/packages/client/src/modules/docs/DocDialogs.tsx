import type { DocPage } from '@penfii/contracts'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { CountedInput } from '../../ui/countedInput'
import { TEMPLATE_NAME_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../../ui/shortCount'
import { TypedDialog } from '../../ui/TypedDialog'
import type { DocActions } from './useDocActions'
import type { useDocConflict } from './useDocConflict'
import type { useDocEditSession } from './useDocEditSession'

/** The questions of the Doc page: dropping my text for the other save, overwriting it, leaving a draft, and saving a template. */
export function DocDialogs({
  page, actions, session, conflict,
}: {
  page: DocPage
  actions: DocActions
  session: ReturnType<typeof useDocEditSession>
  conflict: ReturnType<typeof useDocConflict>
}) {
  const { uploads, canSave, discardOpen, setDiscardOpen, leaveEditing, saveAndFinish } = session
  const { latest, savedByName, savedAtText, resolving, discardMineOpen, setDiscardMineOpen, discardMine, overwriteOpen, askOverwrite: setOverwriteOpen, overwrite, overwriteFailed } = conflict
  const { t } = useI18n()
  const { templateOpen, setTemplateOpen, templateName, setTemplateName, saveAsTemplate } = actions
  return (
    <>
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
          {overwriteFailed ? <p className="board-error" role="alert">{t('docs.conflict.overwriteError')}</p> : null}
          <Button variant="ghost" onClick={() => setOverwriteOpen(false)}>{t('docs.cancel')}</Button>
          <Button variant="danger" disabled={resolving} onClick={() => void overwrite()}>{t('docs.conflict.overwriteConfirm')}</Button>
        </div>
      </Dialog>
      <Dialog open={discardOpen} title={t('docs.edit.finish.title')} onClose={() => setDiscardOpen(false)}>
        <p>{t('docs.edit.finish.body')}</p>
        <div className="dialog-actions">
          {uploads.failed > 0 ? <p className="board-error">{t('composer.failedBlocksSave')}</p> : null}
          <Button variant="ghost" onClick={() => setDiscardOpen(false)}>{t('docs.edit.keep')}</Button>
          <Button variant="secondary" onClick={leaveEditing}>{t('docs.edit.discardAndLeave')}</Button>
          <Button onClick={() => void saveAndFinish()} disabled={!canSave}>{t('docs.edit.saveAndFinish')}</Button>
        </div>
      </Dialog>
      <TypedDialog open={templateOpen} title={t('docs.template.save')} onClose={() => setTemplateOpen(false)} presentation="full">
        <form className="stack"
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
        {page.visibility === 'RESTRICTED' ? <p className="doc-banner is-warning" role="note">{t('docs.template.restricted')}</p> : null}
        <div className="dialog-actions">
          <Button type="button" variant="ghost" onClick={() => setTemplateOpen(false)}>{t('docs.cancel')}</Button>
          <Button type="submit" disabled={!templateName.trim() || shortLength(templateName) > TEMPLATE_NAME_MAX}>{t('docs.template.create')}</Button>
        </div>
        </form>
      </TypedDialog>
    </>
  )
}
