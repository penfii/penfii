import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '../../design/ui'
import { notify } from '../../design/notices'
import { formatDate } from '../../format'
import { useI18n } from '../../i18n/I18nProvider'
import { queries } from '../../data/queries'
import { stateOf, type ReadOnlyBy } from './lifecycle'
import { useSpaceCommand } from './useSpaceCommand'

type Archived = { id: string; name: string; archivedAt?: string | null; archivedBy?: string | null }

/** Who archived and when, said in one line. The person's name is the Workspace member's; an unknown one leaves the date alone. */
function useArchivedLine(workspaceId: string, archivedAt: string | null | undefined, archivedBy: string | null | undefined, keys: { by: 'life.banner.projectBy' | 'life.banner.channelBy'; on: 'life.banner.projectOn' | 'life.banner.channelOn' }) {
  const { t, locale } = useI18n()
  const people = useQuery({ ...queries.people(workspaceId), enabled: workspaceId.length > 0 && Boolean(archivedBy) })
  if (!archivedAt) return ''
  const date = formatDate(locale, { year: 'numeric', month: 'numeric', day: 'numeric' }, new Date(archivedAt))
  const name = people.data?.find((person) => person.userId === archivedBy)?.displayName
  return name ? t(keys.by, { date, name }) : t(keys.on, { date })
}

/**
 * The notice of an archived Project: the same place on every tab (under the tabs), the word "Archived" as text, who and when,
 * and for a Project admin the way back. Everyone else is told to ask an admin; nothing here hides what can still be read.
 */
export function ProjectArchivedBanner({ workspaceId, project, canManage }: { workspaceId: string; project: Archived; canManage: boolean }) {
  const { t } = useI18n()
  const { run } = useSpaceCommand(workspaceId)
  const [busy, setBusy] = useState(false)
  const line = useArchivedLine(workspaceId, project.archivedAt, project.archivedBy, { by: 'life.banner.projectBy', on: 'life.banner.projectOn' })
  const unarchive = async () => {
    setBusy(true)
    const result = await run('PROJECT', project.id, 'unarchive', stateOf(project))
    setBusy(false)
    if (result.ok) notify({ message: t('life.done.projectUnarchived', { name: project.name }) })
    else notify({ kind: 'error', message: result.failure === 'forbidden' ? t('life.failed.permission') : t(result.failure === 'uncertain' ? 'lost.done' : 'life.failed.unarchive') })
  }
  return (
    <section className="life-banner" role="status" aria-label={t('life.badge.archived')}>
      <div className="life-banner-text">
        <strong>{t('life.banner.project')}</strong>
        <span>{line}</span>
        {canManage ? null : <span>{t('life.banner.projectAsk')}</span>}
      </div>
      {canManage ? <Button type="button" disabled={busy} onClick={() => void unarchive()}>{t('life.banner.unarchive')}</Button> : null}
    </section>
  )
}

/**
 * The notice that takes the place of the composer of a read-only channel. Only the reason to lift first is named (Project,
 * then Team, then the channel itself), and only the channel's own archive offers "Unarchive".
 */
export function ChannelReadOnlyBar({ workspaceId, channel, by, canChange }: { workspaceId: string; channel: Archived; by: ReadOnlyBy; canChange: boolean }) {
  const { t } = useI18n()
  const { run } = useSpaceCommand(workspaceId)
  const [busy, setBusy] = useState(false)
  const line = useArchivedLine(workspaceId, channel.archivedAt, channel.archivedBy, { by: 'life.banner.channelBy', on: 'life.banner.channelOn' })
  if (by === 'TEAM') return <div className="read-only-note" role="status">{t('teams.channelReadOnly')}</div>
  if (by === 'PROJECT') return <div className="life-banner is-channel" role="status"><div className="life-banner-text"><strong>{t('life.banner.channelOfProject')}</strong></div></div>
  const unarchive = async () => {
    setBusy(true)
    const result = await run('CHANNEL', channel.id, 'unarchive', stateOf(channel))
    setBusy(false)
    if (result.ok) notify({ message: t('life.done.channelUnarchived', { name: channel.name }) })
    else notify({ kind: 'error', message: result.failure === 'forbidden' ? t('life.failed.permission') : t(result.failure === 'uncertain' ? 'lost.done' : 'life.failed.unarchive') })
  }
  return (
    <div className="life-banner is-channel" role="status">
      <div className="life-banner-text">
        <strong>{t('life.banner.channel')}</strong>
        <span>{line}</span>
        {canChange ? null : <span>{t('life.banner.channelAsk')}</span>}
      </div>
      {canChange ? <Button type="button" disabled={busy} onClick={() => void unarchive()}>{t('life.banner.unarchive')}</Button> : null}
    </div>
  )
}
