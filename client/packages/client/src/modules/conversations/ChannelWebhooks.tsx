import { useEffect, useRef, useState, type FormEvent } from 'react'
import { TypedDialog } from '../../ui/TypedDialog'
import { QueryError } from '../../ui/QueryError'
import { queryKeys } from '../../data/queryKeys'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Webhook, WebhookCreated } from '@penfii/contracts'
import { api } from '../../api'
import { Button, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { useReauth } from '../identity/reauth'
import { errorText } from '../../ui/errorText'
import { WebhookGuide } from './WebhookGuide'
import { useClipboardCopy } from '../../ui/clipboard'
import { formatStamp } from '../../format'
import { CountedInput, focusFirstOver } from '../../ui/countedInput'
import { LABEL_MAX } from '../../ui/labelRule'
import { conversationQueries } from './queries'
import { noAnswer } from '../../ui/lostAnswer'

/** Incoming webhooks for one channel. The secret from create or rotate stays on screen until the person dismisses it. */
export function ChannelWebhooksButton({ channelId, canIssue = true }: { channelId: string; canIssue?: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  // One plain row in the channel's settings: what there is, and the way to manage it (no title repeated as a bar).
  const { data } = useQuery(conversationQueries.webhooks(channelId))
  const active = data?.items.filter((webhook) => !webhook.revoked).length
  return (
    <>
      <div className="settings-row">
        <h3>{active === undefined ? t('channel.webhooks') : t('channel.webhooks.count', { count: active })}</h3>
        <Button type="button" variant="secondary" aria-label={t('channel.webhooks.manageLabel')} onClick={() => setOpen(true)}>{t('channel.manage')}</Button>
      </div>
      {open ? <ChannelWebhooks channelId={channelId} canIssue={canIssue} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

/** `canIssue` false: the caller runs the channel but may not post to it, so they only see the webhooks and revoke them. */
function ChannelWebhooks({ channelId, canIssue, onClose }: { channelId: string; canIssue: boolean; onClose: () => void }) {
  const { t, locale } = useI18n()
  const queryClient = useQueryClient()
  const reauth = useReauth()
  const { confirm, dialog: confirmDialog } = useConfirm()
  const list = useQuery(conversationQueries.webhooks(channelId))
  const [name, setName] = useState('')
  const [actor, setActor] = useState('')
  const [mode, setMode] = useState<'URL_SECRET' | 'SIGNATURE'>('URL_SECRET')
  const [secret, setSecret] = useState<WebhookCreated | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [guide, setGuide] = useState(false)
  const { copy, fallback: copyFallback } = useClipboardCopy()
  const [copied, setCopied] = useState<'url' | 'secret' | null>(null)
  // The form that had focus is replaced by the secret: focus goes to the address, not to the page behind the dialog.
  const secretView = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (secret) secretView.current?.focus()
  }, [secret])

  /** While the secret is on screen, leaving it (Esc, ×, Back) is asked first: it cannot be shown again (CA-16). */
  async function close() {
    if (secret && !(await confirm({ title: t('channel.webhooks.leaveSecret'), body: t('channel.webhooks.leaveSecretBody'), confirmLabel: t('channel.webhooks.leaveSecretConfirm'), tone: 'primary' }))) return
    onClose()
  }
  async function copyValue(which: 'url' | 'secret', value: string) {
    if (await copy(value)) setCopied(which)
  }

  function refresh() {
    return queryClient.invalidateQueries({ queryKey: queryKeys.channelWebhooks(channelId) })
  }

  async function act(work: () => Promise<void>, lost: 'lost.done' | 'channel.webhooks.lost.create' | 'channel.webhooks.lost.rotate' = 'lost.done') {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (caught) {
      // The list is read again: a webhook made without its answer is in it, but nobody has seen its secret.
      if (noAnswer(caught)) void refresh()
      setError(noAnswer(caught) ? t(lost) : errorText(caught, t('error.generic'), t('error.dbUnavailable')))
    } finally {
      setBusy(false)
    }
  }

  function create(event: FormEvent) {
    event.preventDefault()
    if (focusFirstOver(event.currentTarget)) return
    return act(async () => {
      const created = await reauth.run(() => api.createChannelWebhook(channelId, {
        name: name.trim(),
        authMode: mode,
        displayName: actor.trim(),
      }))
      if (!created) return
      setSecret(created)
      setName('')
      setActor('')
      await refresh()
    }, 'channel.webhooks.lost.create')
  }

  // Both stop the current secret at once, so whatever posts with it breaks: asked first, like revoking an invitation.
  async function rotate(webhook: Webhook) {
    if (!(await confirm({ title: t('channel.webhooks.rotate'), body: t('channel.webhooks.rotateConfirm', { name: webhook.name }), confirmLabel: t('channel.webhooks.rotate') }))) return
    return act(async () => {
      const created = await reauth.run(() => api.rotateWebhook(webhook.id))
      if (!created) return
      setSecret(created)
      await refresh()
    }, 'channel.webhooks.lost.rotate')
  }

  async function revoke(webhook: Webhook) {
    if (!(await confirm({ title: t('channel.webhooks.revoke'), body: t('channel.webhooks.revokeConfirm', { name: webhook.name }), confirmLabel: t('channel.webhooks.revoke') }))) return
    return act(async () => {
      const revoked = await reauth.run(() => api.revokeWebhook(webhook.id))
      if (!revoked) return
      setSecret(null)
      await refresh()
    })
  }

  return (
    <TypedDialog open title={t('channel.webhooks.title')} onClose={() => void close()}>
      <div>
        {secret ? (
          <div ref={secretView} tabIndex={-1} className="webhook-secret-view">
            <p>{t('channel.webhooks.secretOnce')}</p>
            <p>{secret.webhook.authMode === 'SIGNATURE' ? t('channel.webhooks.signatureHint') : t('channel.webhooks.urlHint')}</p>
            {/* The whole address to post to, ready to paste; with a signature the address names the webhook and the secret signs. */}
            <div className="webhook-secret-field">
              <span>{t('channel.webhooks.postUrl')}</span>
              <span className="webhook-secret-row">
                <code>{hookUrl(secret)}</code>
                <Button type="button" variant="secondary" onClick={() => void copyValue('url', hookUrl(secret))}>{copied === 'url' ? t('channel.webhooks.copied') : t('channel.webhooks.copy')}</Button>
              </span>
            </div>
            {secret.webhook.authMode === 'SIGNATURE' ? (
              <div className="webhook-secret-field">
                <span>{t('channel.webhooks.signingSecret')}</span>
                <span className="webhook-secret-row">
                  <code>{secret.secret}</code>
                  <Button type="button" variant="secondary" onClick={() => void copyValue('secret', secret.secret)}>{copied === 'secret' ? t('channel.webhooks.copied') : t('channel.webhooks.copy')}</Button>
                </span>
              </div>
            ) : null}
            {copyFallback}
            <div className="dialog-actions">
              <Button type="button" onClick={() => { setSecret(null); setCopied(null) }}>{t('channel.webhooks.secretDone')}</Button>
            </div>
          </div>
        ) : (
          <>
            <p><Button type="button" variant="secondary" onClick={() => setGuide(true)}>{t('channel.webhooks.guide.open')}</Button></p>
            {list.isError && !list.data ? <QueryError query={list} /> : null}
            {list.data && list.data.items.length === 0 ? <p className="hint">{t('channel.webhooks.empty')}</p> : null}
            <ul className="plain-list">
              {(list.data?.items ?? []).map((webhook) => (
                <li key={webhook.id}>
                  <strong>{webhook.name}</strong>
                  {/* Webhooks of one name are told apart by when they were made (and when their secret was last replaced). */}
                  <span className="hint"> {webhook.actorDisplayName} · {webhook.revoked ? t('channel.webhooks.revoked') : t('channel.webhooks.active')} · {t('channel.webhooks.created', { date: formatStamp(webhook.createdAt, locale) })}{webhook.rotatedAt ? ` · ${t('channel.webhooks.rotated', { date: formatStamp(webhook.rotatedAt, locale) })}` : ''}</span>
                  {webhook.revoked ? null : (
                    <span className="dialog-actions">
                      {canIssue ? <Button type="button" variant="secondary" disabled={busy} onClick={() => void rotate(webhook)}>{t('channel.webhooks.rotate')}</Button> : null}
                      <Button type="button" variant="secondary" disabled={busy} onClick={() => void revoke(webhook)}>{t('channel.webhooks.revoke')}</Button>
                    </span>
                  )}
                </li>
              ))}
            </ul>
            {canIssue ? (
            <form className="stack" onSubmit={(event) => void create(event)}>
              <label>
                {t('channel.webhooks.name')}
                <CountedInput value={name} limit={LABEL_MAX} required onChange={(event) => setName(event.target.value)} />
              </label>
              <label>
                {t('channel.webhooks.actor')}
                <CountedInput value={actor} limit={LABEL_MAX} required onChange={(event) => setActor(event.target.value)} />
              </label>
              <label>
                {t('channel.webhooks.mode')}
                <select value={mode} onChange={(event) => setMode(event.target.value === 'SIGNATURE' ? 'SIGNATURE' : 'URL_SECRET')}>
                  <option value="URL_SECRET">{t('channel.webhooks.mode.url')}</option>
                  <option value="SIGNATURE">{t('channel.webhooks.mode.signature')}</option>
                </select>
              </label>
              <div className="dialog-actions">
                {error ? <p className="form-error">{error}</p> : null}
                <Button type="button" variant="secondary" onClick={onClose}>{t('channel.webhooks.done')}</Button>
                <Button type="submit" disabled={busy}>{t('channel.webhooks.create')}</Button>
              </div>
            </form>
            ) : (
              <>
                <p className="hint">{t('channel.webhooks.revokeOnly')}</p>
                <div className="dialog-actions">
                  {error ? <p className="form-error">{error}</p> : null}
                  <Button type="button" variant="secondary" onClick={onClose}>{t('channel.webhooks.done')}</Button>
                </div>
              </>
            )}
          </>
        )}
        {guide ? <WebhookGuide defaultMode={list.data?.items.find((webhook) => !webhook.revoked)?.authMode === 'SIGNATURE' ? 'SIGNATURE' : 'URL_SECRET'} onClose={() => setGuide(false)} /> : null}
        {reauth.dialog}
        {confirmDialog}
      </div>
    </TypedDialog>
  )
}

/** Where a webhook posts: the secret is the address with URL_SECRET; with SIGNATURE the address names the webhook. */
function hookUrl(created: WebhookCreated): string {
  const credential = created.webhook.authMode === 'SIGNATURE' ? created.webhook.id : created.secret
  return `${window.location.origin}/v1/hooks/${credential}`
}
