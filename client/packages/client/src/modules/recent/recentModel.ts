import type { RecentVisit, RecentVisitKind } from '@penfii/contracts'
import type { MessageKey } from '../../i18n/messages'

/** The filters of the Recent visits page: all, or one kind (chats are channels and direct messages). */
export const RECENT_FILTERS: ReadonlyArray<{ id: string; kind: RecentVisitKind | null; label: MessageKey }> = [
  { id: 'all', kind: null, label: 'recent.filter.all' },
  { id: 'ticket', kind: 'TICKET', label: 'recent.filter.ticket' },
  { id: 'doc', kind: 'DOC', label: 'recent.filter.doc' },
  { id: 'chat', kind: 'CONVERSATION', label: 'recent.filter.chat' },
  { id: 'project', kind: 'PROJECT', label: 'recent.filter.project' },
]

export const visitKey = (visit: Pick<RecentVisit, 'kind' | 'targetId'>) => `${visit.kind}:${visit.targetId}`

/** Where a visit opens: a Ticket over its Project's work, a Doc in Docs, a channel in Chat (or its Project), a Project at its overview. */
export function visitHref(workspaceId: string, visit: RecentVisit): string | null {
  const base = `/w/${workspaceId}`
  switch (visit.kind) {
    case 'TICKET':
      return visit.projectId ? `${base}/projects/${visit.projectId}/work?panel=ticket:${visit.targetId}` : null
    case 'DOC':
      return `${base}/docs?doc=${visit.targetId}`
    case 'CONVERSATION':
      return visit.projectId && visit.conversationKind === 'CHANNEL' ? `${base}/projects/${visit.projectId}/chat/${visit.targetId}` : `${base}/c/${visit.targetId}`
    case 'PROJECT':
      return `${base}/projects/${visit.targetId}`
  }
}

export type VisitGroup = 'today' | 'yesterday' | 'week' | 'older'
const DAY = 24 * 60 * 60 * 1000

/** The day of a visit as the person's own calendar sees it: today, yesterday, the 5 days before that ("this week"), earlier. */
export function visitGroup(iso: string, now: Date): VisitGroup {
  const at = new Date(iso)
  const start = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const days = Math.round((start(now) - start(at)) / DAY)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 7) return 'week'
  return 'older'
}

export const GROUP_LABEL: Record<VisitGroup, MessageKey> = {
  today: 'recent.group.today',
  yesterday: 'recent.group.yesterday',
  week: 'recent.group.week',
  older: 'recent.group.older',
}

/** Visits in their order, cut into the day groups (a group appears once, where its first visit is). */
export function groupVisits(visits: RecentVisit[], now: Date): Array<{ group: VisitGroup; items: RecentVisit[] }> {
  const groups: Array<{ group: VisitGroup; items: RecentVisit[] }> = []
  for (const visit of visits) {
    const group = visitGroup(visit.lastVisitedAt, now)
    const last = groups[groups.length - 1]
    if (last?.group === group) last.items.push(visit)
    else groups.push({ group, items: [visit] })
  }
  return groups
}
