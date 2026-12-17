import { useRef, useState, type KeyboardEvent } from 'react'
import type { TicketTemplate } from '@penfii/contracts'
import { useDismiss } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'

/**
 * "티켓 템플릿": the menu at the top of the create form (PFI-150). Hovering or focusing an item previews what it would
 * fill; choosing one applies it, and "템플릿 없이" takes back what the template filled. Hidden when the Project has none.
 */
export function TemplateMenu({
  templates,
  currentId,
  disabled,
  onChoose,
  onNone,
}: {
  templates: readonly TicketTemplate[]
  currentId: string | null
  disabled: boolean
  onChoose: (template: TicketTemplate) => void
  onNone: () => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [previewId, setPreviewId] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useDismiss(open, () => setOpen(false), root)
  const preview = templates.find((template) => template.id === previewId) ?? null

  function close(focus = true) {
    setOpen(false)
    setPreviewId(null)
    if (focus) button.current?.focus()
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      // The menu answers its own Esc; the form must not close with it.
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, at + 1) : Math.max(0, at - 1)
    items[next]?.focus()
  }

  return (
    <div className="template-menu" ref={root} onKeyDown={onKeyDown}>
      <button ref={button} type="button" className="btn btn-secondary" aria-haspopup="listbox" aria-expanded={open} disabled={disabled} onClick={() => setOpen((value) => !value)}>
        {t('templates.menu')}
        {currentId ? `: ${templates.find((template) => template.id === currentId)?.name ?? ''}` : ''}
      </button>
      {open ? (
        <div className="template-menu-panel">
          <ul role="listbox" aria-label={t('templates.menu')} className="template-menu-list">
            {templates.map((template) => (
              <li
                key={template.id}
                role="option"
                aria-selected={template.id === currentId}
                tabIndex={0}
                onMouseEnter={() => setPreviewId(template.id)}
                onFocus={() => setPreviewId(template.id)}
                onClick={() => { close(false); onChoose(template) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    close(false)
                    onChoose(template)
                  }
                }}
              >
                <strong>{template.name}</strong>
                {template.isDefault ? <span className="state-chip">{t('templates.default')}</span> : null}
                {template.summary ? <small className="hint">{template.summary}</small> : null}
              </li>
            ))}
            <li
              role="option"
              aria-selected={currentId === null}
              tabIndex={0}
              onClick={() => { close(false); onNone() }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  close(false)
                  onNone()
                }
              }}
            >
              {t('templates.menu.none')}
            </li>
          </ul>
          {preview ? (
            <div className="template-preview" role="region" aria-label={t('templates.preview')}>
              {preview.title ? <p><strong>{t('work.field.title')}</strong> {preview.title}</p> : null}
              {preview.descriptionMd ? <pre className="template-preview-text">{preview.descriptionMd.slice(0, 400)}</pre> : null}
              {preview.priority ? <p><strong>{t('work.field.priority')}</strong> {t(`work.priority.${preview.priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT'}`)}</p> : null}
              {preview.labelIds.length > 0 ? <p><strong>{t('work.field.labels')}</strong> {String(preview.labelIds.length)}</p> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
