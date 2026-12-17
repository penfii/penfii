import type { Channel } from '@penfii/contracts'
import { useParams } from 'react-router'
import { useI18n } from '../../i18n/I18nProvider'
import { navFoldKey } from '../layoutPrefs'
import { ChannelLink } from './ChatNav'
import { SidebarSection } from './SidebarSection'

/**
 * "Archived channels" (PFI-156): the channels the person can read that are archived, in a section of their own under the
 * active ones. It is the shared sidebar section (one header, fold, count rules), appears only when there is one, starts
 * folded, and has no "new" button and no unread total (an archived channel takes no new message). The fold is kept per
 * Workspace and place, like the other sections; the channel the person is on stays visible under a folded header.
 */
export function ArchivedChannelsGroup({
  workspaceId,
  place,
  channels,
  contextOf,
  linkOf,
  canManageSettings,
}: {
  workspaceId: string
  /** Where the group is (`chat`, or a Project's id), so each keeps its own fold. */
  place: string
  channels: Channel[]
  contextOf?: (channel: Channel) => string | undefined
  linkOf?: (channel: Channel) => string | undefined
  canManageSettings: (channel: Channel) => boolean
}) {
  const { t } = useI18n()
  const { conversationId } = useParams()
  if (channels.length === 0) return null
  const row = (channel: Channel) => (
    <ChannelLink workspaceId={workspaceId} channel={{ ...channel, unreadCount: 0 }} to={linkOf?.(channel)} context={contextOf?.(channel)} canManageSettings={canManageSettings(channel)} />
  )
  const open = channels.find((channel) => channel.conversationId === conversationId)
  return (
    <SidebarSection
      foldKey={navFoldKey(workspaceId, `archived:${place}`)}
      startFolded
      title={`${t('life.sidebar.archivedChannels')} ${String(channels.length)}`}
      className="archived-channels"
      current={open ? row(open) : undefined}
    >
      <ul className="conv-list">
        {channels.map((channel) => (
          <li key={channel.id} className="conv-slot">{row(channel)}</li>
        ))}
      </ul>
    </SidebarSection>
  )
}
