import { useParams, useSearchParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import type { Message } from '@penfii/contracts'
import { queries } from '../../data/queries'
import { useMentionNameOf, type DisplayNames } from '../../markdown/env'
import { prefillFromMessage, rememberPrefill } from '../work/fromChat'
import { CREATE_KEYS, CREATE_PANEL } from '../work/panelParam'

/** "Create Ticket" of a message: whether it is offered, and opening the form from the message. */
export function useTicketFromMessage(message: Message, names: DisplayNames, currentUserId: string) {
  const { workspaceId = '', conversationId = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const nameOf = useMentionNameOf(names)
  const space = useQuery({ ...queries.space(workspaceId), enabled: workspaceId.length > 0 && conversationId.length > 0 })
  /**
   * Opens the Ticket form beside the chat, starting from this message's own text. The menu is closed by `done` only after
   * the address has moved: on a phone the sheet owns a history entry and steps back off it when it closes, so a sheet that
   * closes first (while the form is still being prepared) has its Back run after the form's push and undoes it (S2, WebKit).
   */
  async function make(done: () => void) {
    try {
      const channel = space.data?.channels.find((item) => item.conversationId === conversationId)
      const known: Record<string, string> = { ...names }
      const { parseRefs } = await import('../../markdown/excerpt')
      for (const ref of parseRefs(message.bodyMd ?? '')) {
        const name = ref.kind === 'user' ? nameOf(ref.id) : undefined
        if (name) known[ref.id] = name
      }
      rememberPrefill(message.id, await prefillFromMessage(message, known))
      const next = new URLSearchParams(searchParams)
      for (const key of CREATE_KEYS) next.delete(key)
      next.set('panel', CREATE_PANEL)
      // A Project that is archived takes no new Ticket, so the form is not tied to it (nor to that channel); the person picks one.
      const channelProject = space.data?.projects.find((item) => item.id === channel?.projectId)
      if (channel?.projectId && channelProject && !channelProject.archivedAt) {
        next.set('newProject', channel.projectId)
        next.set('newChannel', channel.id)
      }
      next.set('newAssignee', currentUserId)
      next.set('newFromConv', conversationId)
      next.set('newFromMsg', message.id)
      next.set('newFromRoot', message.threadRootId ?? message.id)
      setSearchParams(next)
    } finally {
      done()
    }
  }
  // An archived Project takes no new Ticket: with none left to make one in, the entry is not offered (hidden, not disabled).
  const ticketProjects = space.data?.projects.filter((project) => !project.archivedAt)
  const offered = Boolean(conversationId) && !message.deleted && (ticketProjects === undefined || ticketProjects.length > 0)
  return { offered, make }
}
