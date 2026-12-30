import { useQuery } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import type { Channel } from '@penfii/contracts'
import { Badge, EmptyState } from '../design/ui'
import { QueryError, lostRead } from '../ui/QueryError'
import { useI18n } from '../i18n/I18nProvider'
import { queries } from '../data/queries'
import { OpenCreate } from '../shell/WorkspaceShell'
import { channelScopeLabel, visibilityLabel } from '../modules/spaces/visibilityLabel'
import { canCreateChannel } from '../modules/spaces/capabilities'
import { isArchivedChannel } from '../modules/spaces/lifecycle'
import { useWorkspaceRole } from '../modules/spaces/useWorkspaceRole'

export function ChatHomePage() {
  const { t } = useI18n()
  const { workspaceId = '' } = useParams()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const role = useWorkspaceRole(workspaceId)
  // Archived channels come last and say so, as in the side list.
  const archived = (channel: Channel) => isArchivedChannel(channel, space.data?.projects ?? [])
  const live = (space.data?.channels ?? []).filter((channel) => !archived(channel))
  const channels = [
    ...live.filter((channel) => !channel.projectId),
    ...live.filter((channel) => channel.projectId),
    ...(space.data?.channels ?? []).filter(archived),
  ]
  const channelSubtitle = (channel: { projectId: string | null; teamId: string | null; visibility: 'PUBLIC' | 'PRIVATE' }) => {
    const project = projectName(channel.projectId) || undefined
    const team = space.data?.teams.find((item) => item.id === channel.teamId)?.name
    const scope = channelScopeLabel(t, channel.visibility, project, team)
    return (channel.visibility === 'PUBLIC' && project && team ? [scope] : [project, scope]).filter(Boolean).join(' · ')
  }
  const projectName = (id: string | null) => space.data?.projects.find((project) => project.id === id)?.name ?? ''
  const dms = (space.data?.dms ?? []).filter((dm) => dm.lastMessageSeq == null || dm.lastMessageSeq > 0)
  return (
    <div className="page-scroll">
      <header className="page-intro">
        <h1>{t('nav.chat')}</h1>
        <p>{t('chat.landingBody')}</p>
      </header>
      {/* Until the Space has loaded the lists are unknown, not empty: no "nothing yet" invitation then. */}
      {lostRead(space) ? <QueryError query={space} /> : !space.data ? <p className="hint" role="status">{t('loading')}</p> : channels.length === 0 && dms.length === 0 ? (
        <EmptyState title={t('chat.emptyTitle')} body={t('chat.emptyBody')}>
          {canCreateChannel(role) ? <OpenCreate kind="channel" label={t('chat.createChannel')} /> : null}
          <OpenCreate kind="dm" label={t('chat.startDm')} />
        </EmptyState>
      ) : (
        <div className="result-list">
          {channels.map((channel) => (
            <Link key={channel.id} className="result-hit" to={`/w/${workspaceId}/c/${channel.conversationId}`}>
              <strong># {channel.name}{archived(channel) ? <> <Badge>{t('recent.archived')}</Badge></> : null}</strong>
              <small>{channel.projectId ? channelSubtitle(channel) : visibilityLabel(t, channel.visibility, false)}</small>
            </Link>
          ))}
          {dms.map((dm) => (
            <Link key={dm.id} className="result-hit" to={`/w/${workspaceId}/c/${dm.conversationId}`}>
              <strong>{dm.peers.map((peer) => peer.displayName).join(', ') || t('dm.short')}</strong>
              <small>{dm.lastMessagePreview ?? t('dm.short')}</small>
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
