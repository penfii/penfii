import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { SpaceLifecycleCommand } from '@penfii/contracts'
import { api } from '../../api'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { queryKeys } from '../../queryKeys'
import { useI18n, CatalogPart } from '../../i18n/I18nProvider'
import { LifecycleConfirm, type ImpactItem } from './LifecycleConfirm'
import { stateOf, type LifecycleFailure, type ReadOnlyBy } from './lifecycle'
import { useSpaceCommand } from './useSpaceCommand'

type Pending = 'archive' | 'trash' | null

type Channel = { id: string; name: string; projectId: string | null; archivedAt?: string | null }

/**
 * The "Archive and delete" part of a channel's settings (PFI-156): archive (or unarchive) and move to the trash, for whoever
 * may change the channel's settings. Only the reason to lift first is named when the channel is read-only for more than one
 * (Project, then Team, then the channel); while a Project or Team holds it, "Unarchive" is not offered. `private-list` rows of a
 * Project's settings use the same section for a channel the admin cannot read.
 */
export function ChannelLifecycleSection(props: Parameters<typeof ChannelLifecycleSectionBody>[0]) {
  // The screen's texts are a catalog part (`lifecycle`): nothing is drawn until they are in.
  return <CatalogPart name="lifecycle"><ChannelLifecycleSectionBody {...props} /></CatalogPart>
}

function ChannelLifecycleSectionBody({
  workspaceId,
  channel,
  readOnlyBy,
  heading = true,
  onChanged,
}: {
  workspaceId: string
  channel: Channel
  readOnlyBy: ReadOnlyBy | null
  /** The settings panel titles the section itself; a row of a list does not. */
  heading?: boolean
  onChanged?: () => void
}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { run } = useSpaceCommand(workspaceId)
  const [pending, setPending] = useState<Pending>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const archivedItself = Boolean(channel.archivedAt)
  // The webhook line counts what the person can see; read only once the confirmation is open.
  const webhooks = useQuery({ queryKey: queryKeys.channelWebhookCount(channel.id), queryFn: () => api.listChannelWebhooks(channel.id), enabled: pending !== null, retry: false })

  const failure = (kind: LifecycleFailure, fallback: string): string => {
    if (kind === 'forbidden') return t('life.failed.permission')
    if (kind === 'same') return t('life.same.archived')
    if (kind === 'changed') return t('life.changed.state')
    if (kind === 'trashed' || kind === 'gone') return t('life.changed.trashed')
    if (kind === 'uncertain') return t('life.failed.unknown')
    return fallback
  }

  const undo = (command: SpaceLifecycleCommand, expected: 'ARCHIVED' | 'TRASHED') => () => {
    void run('CHANNEL', channel.id, command, expected).then((result) => {
      if (!result.ok) notify({ kind: 'error', message: t('life.undo.failed') })
      else onChanged?.()
    })
  }

  const execute = async (command: SpaceLifecycleCommand) => {
    setBusy(true)
    setError(null)
    const result = await run('CHANNEL', channel.id, command, stateOf(channel))
    setBusy(false)
    if (!result.ok) {
      setError(failure(result.failure, command === 'archive' ? t('life.failed.archive') : command === 'unarchive' ? t('life.failed.unarchive') : t('life.failed.trash')))
      if (result.failure === 'same' || result.failure === 'changed') setPending(null)
      return
    }
    setPending(null)
    onChanged?.()
    const name = channel.name
    if (command === 'archive') notify({ message: t('life.done.channelArchived', { name }), action: { label: t('notice.undo'), run: undo('unarchive', 'ARCHIVED') } })
    else if (command === 'unarchive') notify({ message: t('life.done.channelUnarchived', { name }) })
    else {
      notify({ message: t('life.done.channelTrashed', { name }), action: { label: t('notice.undo'), run: undo('restore-from-trash', 'TRASHED') } })
      // The channel is gone from the person's Space: go to where its chat lives.
      void navigate(channel.projectId ? `/w/${workspaceId}/projects/${channel.projectId}/chat` : `/w/${workspaceId}/chat`)
    }
  }

  const webhookCount = webhooks.data ? webhooks.data.items.filter((item) => !item.revoked).length : null
  const archiveItems: ImpactItem[] = [
    { key: 'webhook', title: webhookCount === null || webhookCount === 0 ? t('life.channel.archive.webhookAny') : t('life.channel.archive.webhook', { count: String(webhookCount) }), hint: t('life.channel.archive.webhookHint') },
    { key: 'automation', title: t('life.channel.archive.automation'), hint: t('life.channel.archive.automationHint') },
  ]
  const trashItems: ImpactItem[] = [{ key: 'tickets', title: t('life.channel.trash.tickets'), hint: t('life.channel.trash.ticketsHint') }]

  return (
    <>
      {heading ? <h3>{t('life.channel.title')}</h3> : null}
      {readOnlyBy === 'PROJECT' ? <p className="hint">{t('life.channel.byProject')}</p> : null}
      {readOnlyBy === 'TEAM' ? <p className="hint">{t('life.channel.byTeam')}</p> : null}
      {error && pending === null ? <p className="board-error" role="alert">{error}</p> : null}
      {archivedItself ? (
        <>
          <p className="hint">{t('life.channel.archiveLead')}</p>
          {readOnlyBy === 'CHANNEL' ? <Button type="button" variant="secondary" disabled={busy} onClick={() => void execute('unarchive')}>{t('life.channel.unarchiveButton')}</Button> : null}
        </>
      ) : (
        <>
          <p className="hint">{t('life.channel.archiveLead')}</p>
          <Button type="button" variant="secondary" disabled={busy} onClick={() => { setError(null); setPending('archive') }}>{t('life.channel.archiveButton')}</Button>
        </>
      )}
      <p className="hint">{t('life.channel.trashLead')}</p>
      <Button type="button" variant="secondary" disabled={busy} onClick={() => { setError(null); setPending('trash') }}>{t('life.channel.trashButton')}</Button>
      <LifecycleConfirm
        open={pending === 'archive'}
        title={t('life.channel.archive.confirmTitle', { name: channel.name })}
        lead={t('life.channel.archive.confirmLead')}
        items={archiveItems}
        notes={[t('life.project.archive.countNote')]}
        confirmLabel={t('life.channel.archiveButton')}
        busyLabel={t('life.confirm.archiving')}
        tone="primary"
        busy={busy}
        error={pending === 'archive' ? error : null}
        onConfirm={() => void execute('archive')}
        onCancel={() => setPending(null)}
      />
      <LifecycleConfirm
        open={pending === 'trash'}
        title={t('life.channel.trash.confirmTitle', { name: channel.name })}
        lead={t('life.channel.trash.confirmLead')}
        items={trashItems}
        notes={[t('life.channel.trash.keepNote')]}
        confirmLabel={t('life.channel.trashButton')}
        busyLabel={t('life.confirm.trashing')}
        tone="danger"
        busy={busy}
        error={pending === 'trash' ? error : null}
        onConfirm={() => void execute('trash')}
        onCancel={() => setPending(null)}
      />
    </>
  )
}
