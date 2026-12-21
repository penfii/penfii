import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isApiError, newIdempotencyKey } from '@penfii/api-client'
import type { SpacePurgeCounts, TrashedSpace } from '@penfii/contracts'
import { api } from '../../api'
import { Button, Dialog } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { useReauth } from '../identity/reauth'
import { purgeQueries } from './purgeQueries'
import './lifecycle.css'

/** The name that confirms the deletion: as typed, trimmed; for a channel the `#` is optional. Same rule as the server's. */
export function typedNameMatches(typed: string, name: string, channel: boolean): boolean {
  const trimmed = typed.trim()
  const bare = channel && trimmed.startsWith('#') ? trimmed.slice(1) : trimmed
  return bare !== '' && bare === name
}

const COUNTS: ReadonlyArray<keyof SpacePurgeCounts> = ['channels', 'tickets', 'docs', 'messages', 'files']

type Failure = 'changed' | 'gone' | 'forbidden' | 'mismatch' | 'uncertain' | 'rejected'

function failureOf(caught: unknown): Failure {
  if (!isApiError(caught)) return 'uncertain'
  if (caught.status === 409) {
    if (caught.code === 'state_changed') return 'changed'
    if (caught.code === 'confirm_name_mismatch') return 'mismatch'
    if (caught.code === 'project_not_trashed' || caught.code === 'channel_not_trashed') return 'gone'
    return 'rejected'
  }
  if (caught.status === 404) return 'gone'
  if (caught.status === 403) return 'forbidden'
  if (caught.status >= 500 || caught.status === 0) return 'uncertain'
  return 'rejected'
}

/**
 * The confirmation before a Project or channel in the trash is deleted for good (PFI-170): what goes (counted from what the
 * person may read; the rest is named by kind), what stays, that the prefix is retired and the deletion cannot be undone,
 * whether the sign-in is recent, and the name to type. The red button waits for the name. A stale sign-in is asked for when
 * the deletion is sent (`useReauth`): the dialog stays open, the typed name stays, and the same request is sent once more.
 * Nothing is deleted on any failure; the list is read again and the dialog says why in plain words.
 */
export function SpacePurgeDialog({ item, onClose, onStart, onDone }: { item: TrashedSpace; onClose: () => void; onStart: () => void; onDone: (purged: boolean) => void }) {
  const { t } = useI18n()
  const reauth = useReauth({ passwordNote: t('life.purge.reauth.need') })
  const impact = useQuery(purgeQueries.impact(item.kind, item.id))
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const key = useRef(newIdempotencyKey())
  const channel = item.kind === 'CHANNEL'
  const data = impact.data
  const matches = typedNameMatches(typed, item.name, channel)
  const counted = data ? COUNTS.filter((name) => data.counts[name] > 0) : []

  const submit = async () => {
    if (!data || !data.canPurge || !matches || busy) return
    setBusy(true)
    setError(null)
    onStart()
    try {
      const result = await reauth.run(() => api.purgeSpace(item.kind, item.id, { confirmName: typed, expectedTrashedAt: data.trashedAt }, key.current))
      if (result === undefined) {
        // The person gave up the sign-in: nothing was sent.
        onDone(false)
        return
      }
      onDone(true)
    } catch (caught) {
      const failure = failureOf(caught)
      // An answer that never came may have been applied: the same key is kept for the retry. Any definite answer ends it.
      if (failure !== 'uncertain') key.current = newIdempotencyKey()
      setError(t(`life.purge.error.${failure}`))
      onDone(false)
    } finally {
      setBusy(false)
    }
  }

  const label = channel ? `#${item.name}` : item.name
  const refusal = data && !data.canPurge ? (data.refusal ?? 'workspace_admin_required') : null
  const keeps = channel
    ? [t('life.purge.keep.CHANNEL.tickets'), t('life.purge.keep.files'), t('life.purge.keep.audit')]
    : [t('life.purge.keep.PROJECT.moved'), t('life.purge.keep.PROJECT.docs'), t('life.purge.keep.files'), t('life.purge.keep.audit')]

  return (
    <>
      <Dialog open title={t(`life.purge.title.${item.kind}`, { name: item.name })} onClose={() => { if (!busy) onClose() }} size="md" presentation="full">
        <form className="life-confirm life-purge" onSubmit={(event) => { event.preventDefault(); void submit() }}>
          <p className="confirm-body">{t('life.purge.lead')}</p>
          {impact.isPending ? <p className="hint" role="status">{t('life.purge.loading')}</p> : null}
          {impact.isError ? (
            <p className="board-error" role="alert">
              {t('life.purge.loadError')} <Button type="button" variant="secondary" onClick={() => void impact.refetch()}>{t('life.purge.retry')}</Button>
            </p>
          ) : null}
          {data ? (
            <>
              <section aria-labelledby="life-purge-removes">
                <h3 id="life-purge-removes">{t('life.purge.removes')}</h3>
                <ul className="life-impact">
                  <li><strong>{label}</strong></li>
                  {counted.map((name) => <li key={name}>{t(`life.purge.count.${name}`, { count: String(data.counts[name]) })}</li>)}
                  {counted.length === 0 && data.restricted.length === 0 ? <li><small>{t('life.purge.nothing')}</small></li> : null}
                </ul>
                {data.restricted.length > 0 ? <p className="hint life-confirm-note">{t('life.purge.restricted', { kinds: data.restricted.map((kind) => t(`life.purge.restricted.${kind}`)).join(', ') })}</p> : null}
              </section>
              <section aria-labelledby="life-purge-keeps">
                <h3 id="life-purge-keeps">{t('life.purge.keeps')}</h3>
                <ul className="life-impact">{keeps.map((text) => <li key={text}>{text}</li>)}</ul>
              </section>
              {data.ticketPrefix ? <p className="hint life-confirm-note">{t('life.purge.prefix', { prefix: data.ticketPrefix })}</p> : null}
              <p className="life-purge-warning" role="note"><strong>{t('life.purge.irreversible')}</strong></p>
              <p className="hint life-confirm-note" role="status">{data.recentlyAuthenticated ? t('life.purge.reauth.ok') : t('life.purge.reauth.need')}</p>
              {refusal ? <p className="board-error" role="alert">{t(`life.purge.refusal.${refusal}`)}</p> : null}
            </>
          ) : null}
          <label className="field life-purge-type">
            <span className="field-label">{t('life.purge.typeLabel')}</span>
            <input type="text" value={typed} autoComplete="off" autoCapitalize="off" spellCheck={false} disabled={busy || (data ? !data.canPurge : true)} onChange={(event) => setTyped(event.target.value)} aria-describedby="life-purge-hint" />
            <small id="life-purge-hint" className="field-hint">{t(`life.purge.typeHint.${item.kind}`, { name: item.name })}</small>
          </label>
          <div aria-live="polite">{error ? <p className="board-error" role="alert">{error}</p> : null}</div>
          <div className="dialog-actions life-confirm-actions">
            <Button type="button" variant="secondary" data-autofocus disabled={busy} onClick={onClose}>{t('life.cancel')}</Button>
            <Button type="submit" variant="danger" disabled={busy || !data || !data.canPurge || !matches} aria-busy={busy || undefined}>
              {busy ? t('life.purge.busy') : t('life.purge.confirm')}
            </Button>
          </div>
        </form>
      </Dialog>
      {reauth.dialog}
    </>
  )
}
