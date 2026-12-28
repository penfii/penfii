import { useEffect } from 'react'
import { useLocation } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { Space } from '@penfii/contracts'
import { useI18n } from '../i18n/I18nProvider'
import { queries } from '../data/queries'
import { claimTitle } from '../app/titleOwner'

/**
 * The browser tab says in which Workspace the person is, where, and how much is unread in Chat (CA-04, PFI-154):
 * "(3) Acme – #general – Penfii". The Workspace comes first because a narrow tab shows only the start of its title, and
 * tabs of several instances or Workspaces are told apart by it. The app name is not said twice when the Workspace has
 * the same name ("Penfii – Home", not "Penfii – Home – Penfii").
 */
export function documentTitle({ unread, place, workspace, app }: { unread: number; place: string | null; workspace: string | null; app: string }): string {
  const sameAsApp = workspace !== null && workspace.trim().toLocaleLowerCase() === app.trim().toLocaleLowerCase()
  const parts = [workspace, place, sameAsApp ? null : app].filter((part): part is string => Boolean(part))
  return `${unread > 0 ? `(${String(unread)}) ` : ''}${parts.join(' – ')}`
}

/** The conversation an address shows: `/c/:id` in Chat or `/chat/:id` in a Project. */
export function conversationInPath(pathname: string): string | null {
  return /\/(?:c|chat)\/([0-9a-f-]{36})(?:\/|$)/i.exec(pathname)?.[1] ?? null
}

/** A channel as `#name`, a DM as its people; null when the conversation is not in the side list. */
export function conversationPlace(space: Space | undefined, conversationId: string | null): string | null {
  if (!space || !conversationId) return null
  const channel = space.channels.find((item) => item.conversationId === conversationId)
  if (channel) return `#${channel.name}`
  const dm = space.dms.find((item) => item.conversationId === conversationId)
  return dm ? dm.peers.map((peer) => peer.displayName).join(', ') || null : null
}

/** Unread messages in Chat, as the side list counts them. */
export function chatUnread(space: Space | undefined): number {
  if (!space) return 0
  return space.channels.reduce((sum, channel) => sum + channel.unreadCount, 0) + space.dms.reduce((sum, dm) => sum + dm.unreadCount, 0)
}

export function useDocumentTitle(workspaceId: string, workspace: string | null, area: string | null): void {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 })
  const app = t('app.name')
  const title = documentTitle({ unread: chatUnread(space.data), place: conversationPlace(space.data, conversationInPath(pathname)) ?? area, workspace, app })
  useEffect(() => {
    document.title = title
  }, [title])
  useEffect(() => {
    const release = claimTitle()
    return () => {
      release()
      document.title = app
    }
  }, [app])
}
