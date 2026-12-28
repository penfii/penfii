import { useI18n } from '../../i18n/I18nProvider'
import { TemplateMenu } from './TemplateMenu'
import type { CreateTemplatesState } from './useCreateTemplates'

/** The template menu and what the last choice did. */
export function CreateTemplates({ templates, currentId, busy }: { templates: CreateTemplatesState; currentId: string | null; busy: boolean }) {
  const { t } = useI18n()
  const { notes } = templates
  return (
    <>
      {templates.failed ? (
        <p className="board-note" role="note">
          {t('templates.loadFailed')} <button type="button" className="link-button" onClick={templates.retry}>{t('templates.retry')}</button>
        </p>
      ) : null}
      {templates.list && templates.list.length > 0 ? (
        <TemplateMenu templates={templates.list} currentId={currentId} disabled={busy} onChoose={(template) => void templates.choose(template)} onNone={templates.none} />
      ) : null}
      {notes ? (
        <div className="template-notes" role="status">
          <p>{notes.message}</p>
          {notes.stripped > 0 ? <p>{t('mdEditor.template.stripped', { count: notes.stripped })}</p> : null}
          {notes.descriptionKept ? (
            <p>
              {t('templates.descriptionKept')} · <button type="button" className="link-button" disabled={busy} onClick={templates.addFormat}>{t('templates.appendFormat')}</button>
            </p>
          ) : null}
          {notes.skipped.length > 0 ? (
            <div role="group" aria-label={t('templates.skipped', { count: notes.skipped.length })}>
              <p><strong>{t('templates.skipped', { count: notes.skipped.length })}</strong></p>
              <ul>
                {notes.skipped.map((item, index) => (
                  <li key={`${item.field}-${String(index)}`}>
                    {item.reason === 'group'
                      ? t('templates.skip.group', { group: item.groupName ?? '', count: item.count ?? 0 })
                      : item.reason === 'labels'
                        ? t('templates.skip.labels', { count: item.count ?? 0 })
                        : t(`templates.skip.${item.reason}`)}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
