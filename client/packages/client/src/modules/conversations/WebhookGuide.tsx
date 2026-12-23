import { useId, useState } from 'react'
import { Button, Dialog } from '../../design/ui'
import { CatalogPart, useI18n } from '../../i18n/I18nProvider'
import { useClipboardCopy } from '../../ui/clipboard'
import './webhookGuide.css'
import { webhookExamples, type GuideFormat, type GuideMode } from './webhookExamples'

const ROWS = ['201', '400', '401', '409', '422', '429', '5xx'] as const

/**
 * A read-only guide to posting through an incoming webhook, opened from the channel's webhook management. The mode and the
 * format only choose which example is shown: nothing here reads a secret, changes a webhook or sends a message.
 * Closing it returns to the management dialog that opened it.
 */
export function WebhookGuide(props: { defaultMode: GuideMode; onClose: () => void }) {
  // The guide's texts are a catalog part of their own: the dialog opens when they are in.
  return <CatalogPart name="webhookGuide"><GuideBody {...props} /></CatalogPart>
}

function GuideBody({ defaultMode, onClose }: { defaultMode: GuideMode; onClose: () => void }) {
  const { t } = useI18n()
  const [mode, setMode] = useState<GuideMode>(defaultMode)
  const [format, setFormat] = useState<GuideFormat>('plain')
  const [copied, setCopied] = useState(false)
  const { copy, fallback } = useClipboardCopy()
  const example = webhookExamples(mode, format, window.location.origin)
  const modeId = useId()
  const formatId = useId()
  return (
    <Dialog open title={t('channel.webhooks.guide.title')} onClose={onClose} closeWithBack={false}>
      <div className="webhook-guide">
        <p className="hint">{t('channel.webhooks.guide.readOnly')}</p>
        <div className="webhook-guide-controls">
          <label htmlFor={modeId}>
            {t('channel.webhooks.guide.mode')}
            <select id={modeId} value={mode} onChange={(event) => { setMode(event.target.value === 'SIGNATURE' ? 'SIGNATURE' : 'URL_SECRET'); setCopied(false) }}>
              <option value="URL_SECRET">{t('channel.webhooks.mode.url')}</option>
              <option value="SIGNATURE">{t('channel.webhooks.mode.signature')}</option>
            </select>
          </label>
          <label htmlFor={formatId}>
            {t('channel.webhooks.guide.format')}
            <select id={formatId} value={format} onChange={(event) => { setFormat(event.target.value === 'markdown' ? 'markdown' : 'plain'); setCopied(false) }}>
              <option value="plain">{t('channel.webhooks.guide.format.plain')}</option>
              <option value="markdown">{t('channel.webhooks.guide.format.markdown')}</option>
            </select>
          </label>
        </div>

        <h3>{t('channel.webhooks.guide.example')}</h3>
        <pre className="webhook-guide-code" role="region" tabIndex={0} aria-label={t('channel.webhooks.guide.example')}><code>{example.curl}</code></pre>
        <p className="hint">{t('channel.webhooks.guide.example.note')}</p>
        <div className="dialog-actions">
          <Button type="button" variant="secondary" onClick={() => void copy(example.curl).then(setCopied)}>{t('channel.webhooks.guide.copy')}</Button>
          <span role="status" className="hint">{copied ? t('channel.webhooks.guide.copied') : ''}</span>
        </div>
        {fallback}

        <h3>{t('channel.webhooks.guide.request')}</h3>
        <p>{mode === 'SIGNATURE' ? t('channel.webhooks.guide.request.signature') : t('channel.webhooks.guide.request.url')}</p>
        <p>{t('channel.webhooks.guide.request.body')}</p>
        <p>{t('channel.webhooks.guide.request.markdown')}</p>
        <p>{t('channel.webhooks.guide.request.links')}</p>
        <p>{t('channel.webhooks.guide.request.author')}</p>

        <h3>{t('channel.webhooks.guide.limits')}</h3>
        <p>{t('channel.webhooks.guide.limits.size')}</p>
        <p>{t('channel.webhooks.guide.limits.over')}</p>
        <p>{t('channel.webhooks.guide.limits.rate')}</p>

        <h3>{t('channel.webhooks.guide.retry')}</h3>
        <p>{t('channel.webhooks.guide.retry.key')}</p>
        <p>{t('channel.webhooks.guide.retry.how')}</p>
        <p>{t('channel.webhooks.guide.retry.keep')}</p>

        <h3>{t('channel.webhooks.guide.errors')}</h3>
        <table className="webhook-guide-errors">
          <thead>
            <tr>
              <th scope="col">{t('channel.webhooks.guide.errors.status')}</th>
              <th scope="col">{t('channel.webhooks.guide.errors.meaning')}</th>
              <th scope="col">{t('channel.webhooks.guide.errors.action')}</th>
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => (
              <tr key={row}>
                <th scope="row">{row}</th>
                <td>{t(`channel.webhooks.guide.err.${row}.meaning`)}</td>
                <td>{t(`channel.webhooks.guide.err.${row}.action`)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="dialog-actions">
          <Button type="button" onClick={onClose}>{t('channel.webhooks.guide.back')}</Button>
        </div>
      </div>
    </Dialog>
  )
}
