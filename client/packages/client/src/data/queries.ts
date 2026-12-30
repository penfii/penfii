import { ApiError } from '@penfii/api-client'
import { finishPendingLogout, pendingLogout, readMe } from './pendingLogout'
import { infiniteQueryOptions, queryOptions, type Query } from '@tanstack/react-query'
import { meAnswered, ownerStamp } from './pushOwner'
import { COVERED_STALE_MS, currentFor, noticesCome } from './freshness'
import type { ArchiveSort, DocNode, LaterState, ProjectSchedule, RecentVisitKind, ScopeLens, TrashSort, WatchTargetKind } from '@penfii/contracts'
import { withSignal } from '@penfii/api-client'
import { api } from '../api'
import { queryKeys } from './queryKeys'
import { readFilled } from './feedPages'
import { waitForProjectRestore } from './projectRestore'

const SCHEDULE_PAGES_MAX = 5

/** Every page of the Project's schedule list, merged: the Gantt draws one list. */
async function loadSchedule(projectId: string, signal: AbortSignal): Promise<ProjectSchedule> {
  let page = await withSignal(signal, () => api.getProjectSchedule(projectId, { limit: 1000 }))
  const merged: ProjectSchedule = { ...page, items: [...page.items], edges: [...page.edges] }
  for (let count = 1; page.nextCursor && count < SCHEDULE_PAGES_MAX; count += 1) {
    const cursor = page.nextCursor
    page = await withSignal(signal, () => api.getProjectSchedule(projectId, { limit: 1000, cursor }))
    merged.items.push(...page.items)
    for (const edge of page.edges) if (!merged.edges.some((known) => known.id === edge.id)) merged.edges.push(edge)
    merged.nextCursor = page.nextCursor
  }
  return merged
}

/**
 * Every comment of a page. The API hands them out oldest first, a page at a time, so reading only the first page would hide
 * the newest ones: what was just written, what a link points at, and the count.
 */
async function loadDocComments(docId: string, signal: AbortSignal) {
  let page = await withSignal(signal, () => api.getDocComments(docId))
  const items = [...page.items]
  while (page.nextCursor) {
    const cursor = page.nextCursor
    page = await withSignal(signal, () => api.getDocComments(docId, cursor))
    items.push(...page.items)
  }
  return { items, nextCursor: null }
}

type Scope = { kind: 'TEAM'; teamId: string } | { kind: 'WORKSPACE' }

/**
 * One key and one fetch per server resource. Screens spread these into `useQuery` and add only what
 * differs there (`enabled`, polling), so every screen shares one cache entry for the same thing.
 */
/** Rows per page of the archive and the trash lists. */
const LIFECYCLE_PAGE = 100

/** Whether another reader on screen holds a current answer: one that reads at every notice, while notices come. */
const keptByAnother = (query: Query<DocNode[], Error, DocNode[], ReturnType<typeof queryKeys.docTree>>) => noticesCome() && query.state.status === 'success' && !query.state.isInvalidated
  && query.observers.filter((observer) => observer.options.enabled !== false).length > 1

export const queries = {
  // Session and server
  // Read again on session events (they invalidate it); the sign-in gate asks on every open.
  me: () => queryOptions({
    queryKey: queryKeys.me,
    queryFn: ({ signal }) => {
      const read = () => {
        // Read before the request leaves: a sign-out that happens meanwhile must win over this answer.
        const since = ownerStamp()
        return withSignal(signal, () => readMe()).then((me) => {
          meAnswered(me.id, since)
          return me
        })
      }
      if (!pendingLogout()) return read()
      // A sign-out that has not reached the server is finished first; until then this browser is signed out (PFI-254).
      return finishPendingLogout().then((done) => {
        if (!done) throw new ApiError(401, 'unauthenticated', 'unauthenticated')
        return read()
      })
    },
    retry: false,
    staleTime: currentFor(COVERED_STALE_MS),
  }),
  people: (workspaceId: string) => queryOptions({ queryKey: queryKeys.people(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listPeople(workspaceId)) }),
  departments: (workspaceId: string) => queryOptions({ queryKey: queryKeys.departments(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listDepartments(workspaceId)) }),
  identities: () => queryOptions({ queryKey: queryKeys.identities, queryFn: ({ signal }) => withSignal(signal, () => api.identities()), retry: false }),
  mfaStatus: () => queryOptions({ queryKey: queryKeys.mfa, queryFn: ({ signal }) => withSignal(signal, () => api.mfaStatus()), retry: false }),
  sessions: () => queryOptions({ queryKey: queryKeys.sessions, queryFn: ({ signal }) => withSignal(signal, () => api.sessions()), retry: false }),
  oauthGrants: () => queryOptions({ queryKey: queryKeys.oauthGrants, queryFn: ({ signal }) => withSignal(signal, () => api.oauthGrants()), retry: false }),
  oauthRequest: (id: string) => queryOptions({ queryKey: queryKeys.oauthRequest(id), queryFn: ({ signal }) => withSignal(signal, () => api.consentRequest(id)), retry: false }),
  serverInfo: () => queryOptions({ queryKey: queryKeys.serverInfo, queryFn: ({ signal }) => withSignal(signal, () => api.serverInfo()), staleTime: COVERED_STALE_MS }),
  /** The sign-in providers and whether "keep me signed in" is offered (one public request for the sign-in page). */
  authOptions: () => queryOptions({ queryKey: queryKeys.authProviders, queryFn: ({ signal }) => withSignal(signal, () => api.authOptions()), retry: false }),
  invitationPreview: (token: string) =>
    queryOptions({
      queryKey: queryKeys.invitationPreview(token),
      queryFn: ({ signal }) => withSignal(signal, () => api.previewInvitation(token)),
      retry: false,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
    }),
  notificationPreferences: () => queryOptions({ queryKey: queryKeys.notificationPreferences, queryFn: ({ signal }) => withSignal(signal, () => api.getNotificationPreferences()) }),
  mutedChannels: () => queryOptions({ queryKey: queryKeys.mutedChannels, queryFn: ({ signal }) => withSignal(signal, () => api.getMutedChannels()) }),

  // Workspace
  workspaces: () => queryOptions({ queryKey: queryKeys.workspaces, queryFn: ({ signal }) => withSignal(signal, () => api.listWorkspaces()) }),
  workspaceCreation: () => queryOptions({ queryKey: queryKeys.workspaceCreation, queryFn: ({ signal }) => withSignal(signal, () => api.workspaceCreationOpen()) }),
  // No abort signal: a place archived, trashed or restored makes the command's own refresh and the server's `space.changed` ask for the
  // Space in the same moment, and the second invalidation would cancel the first read on the wire (WebKit: "Load request cancelled").
  // A read that is superseded finishes and its answer is dropped.
  // The shell already watches Space. Adding a panel or a lazy-loaded sidebar should use that answer;
  // socket invalidation, focus and reconnect still refresh the shared query.
  space: (workspaceId: string) => queryOptions({
    queryKey: queryKeys.space(workspaceId),
    queryFn: () => api.getSpace(workspaceId),
    refetchOnMount: (query) => query.getObserversCount() <= 1,
  }),
  spaceTrash: (workspaceId: string) => queryOptions({ queryKey: queryKeys.spaceTrash(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listSpaceTrash(workspaceId)), retry: false }),
  projectLifecycle: (projectId: string) => queryOptions({ queryKey: queryKeys.projectLifecycle(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectLifecycle(projectId)), retry: false }),
  channelLifecycle: (channelId: string) => queryOptions({ queryKey: queryKeys.channelLifecycle(channelId), queryFn: ({ signal }) => withSignal(signal, () => api.getChannelLifecycle(channelId)), retry: false }),
  projectJoinGuide: (projectId: string) => queryOptions({ queryKey: queryKeys.projectJoinGuide(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectJoinGuide(projectId)), retry: false }),
  organization: (workspaceId: string, organizationId: string) =>
    queryOptions({ queryKey: queryKeys.organization(workspaceId, organizationId), queryFn: ({ signal }) => withSignal(signal, () => api.organizationDirectory(workspaceId, organizationId)) }),
  workspaceStorage: (workspaceId: string) => queryOptions({ queryKey: queryKeys.workspaceStorage(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.workspaceStorage(workspaceId)), retry: false }),
  mcpPolicy: (workspaceId: string) => queryOptions({ queryKey: queryKeys.mcpPolicy(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.mcpPolicy(workspaceId)), retry: false }),
  adminMembers: (workspaceId: string) => queryOptions({ queryKey: queryKeys.adminMembers(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listMembers(workspaceId)) }),
  adminInvitations: (workspaceId: string) => queryOptions({ queryKey: queryKeys.adminInvitations(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listInvitations(workspaceId)) }),
  adminProjectsWithoutAdmin: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.adminProjectsWithoutAdmin(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listProjectsWithoutAdmin(workspaceId)) }),
  adminChannelsWithoutManager: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.adminChannelsWithoutManager(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listChannelsWithoutManager(workspaceId)) }),
  adminDocsWithoutManager: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.adminDocsWithoutManager(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.listDocsWithoutManager(workspaceId)) }),
  teamProjects: (workspaceId: string, teamId: string) =>
    queryOptions({ queryKey: queryKeys.teamProjects(workspaceId, teamId), queryFn: ({ signal }) => withSignal(signal, () => api.listTeamProjects(workspaceId, teamId)), enabled: teamId.length > 0 }),
  adminTeamMembers: (workspaceId: string, teamId: string) =>
    queryOptions({ queryKey: queryKeys.adminTeamMembers(workspaceId, teamId), queryFn: ({ signal }) => withSignal(signal, () => api.listTeamMembers(workspaceId, teamId)) }),
  inboxUnread: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.inboxUnread(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getInbox(workspaceId, { state: 'unread', limit: 1 })) }),
  subscription: (kind: WatchTargetKind, targetId: string) =>
    queryOptions({ queryKey: queryKeys.subscription(kind, targetId), queryFn: ({ signal }) => withSignal(signal, () => api.getSubscription(kind, targetId)) }),
  directorySearch: (workspaceId: string, query: string, types?: string) =>
    queryOptions({ queryKey: queryKeys.directorySearch(workspaceId, query, types ?? 'all'), queryFn: ({ signal }) => withSignal(signal, () => api.searchDirectory(workspaceId, { q: query, types })) }),
  palette: (workspaceId: string, query: string) =>
    queryOptions({ queryKey: queryKeys.palette(workspaceId, query), queryFn: ({ signal }) => withSignal(signal, () => api.search(workspaceId, { q: query, kind: 'all', limit: 6 })), retry: false }),

  // Personal
  drafts: (workspaceId: string) => queryOptions({ queryKey: queryKeys.drafts(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getDrafts(workspaceId)) }),
  // No abort signal on the favorites and the saved-for-later list, for the reason given at `space`: a screen that mounts late (the
  // side list's Docs, a moment after the first reads) reads them again, and the change batch of a Project that comes in the same
  // moment marks them old once more; the second invalidation would cancel the read on the wire. The superseded read finishes.
  // A list that mounts while another one already watches the favorites uses that answer, as `space` does (PFI-176).
  favorites: (workspaceId: string) => queryOptions({
    queryKey: queryKeys.favorites(workspaceId),
    queryFn: () => api.getFavorites(workspaceId),
    refetchOnMount: (query) => query.getObserversCount() <= 1,
  }),
  favoriteFolders: (workspaceId: string) => queryOptions({ queryKey: queryKeys.favoriteFolders(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getFavoriteFolders(workspaceId)) }),
  later: (workspaceId: string, state: LaterState) => queryOptions({ queryKey: queryKeys.later(workspaceId, state), queryFn: () => api.getLater(workspaceId, state) }),

  // Work
  homeWork: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.homeWork(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getScopeDataset(workspaceId, { kind: 'WORKSPACE' }, 'ASSIGNED')) }),
  scopeDataset: (workspaceId: string, scope: Scope, lens: ScopeLens, projectIds: string[]) =>
    queryOptions({
      queryKey: queryKeys.scopeDataset(workspaceId, scope, lens, projectIds),
      queryFn: ({ signal }) => withSignal(signal, () => api.getScopeDataset(workspaceId, scope, lens, projectIds)),
    }),
  projectBoard: (projectId: string) => queryOptions({ queryKey: queryKeys.projectBoard(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectBoard(projectId)), staleTime: currentFor(COVERED_STALE_MS) }),
  projectPlanning: (projectId: string) => queryOptions({ queryKey: queryKeys.projectPlanning(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectPlanning(projectId)) }),
  ticketTemplates: (projectId: string) => queryOptions({ queryKey: queryKeys.ticketTemplates(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.listTicketTemplates(projectId)) }),
  labelGroups: (projectId: string) => queryOptions({ queryKey: queryKeys.labelGroups(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.listLabelGroups(projectId)) }),
  projectLabels: (projectId: string) => queryOptions({ queryKey: queryKeys.projectLabels(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectLabels(projectId)) }),
  projectPrivateChannels: (projectId: string) => queryOptions({ queryKey: queryKeys.projectPrivateChannels(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.listProjectPrivateChannels(projectId)) }),
  channelMembers: (channelId: string) => queryOptions({ queryKey: queryKeys.channelMembers(channelId), queryFn: ({ signal }) => withSignal(signal, () => api.getChannelMembers(channelId)) }),
  projectMembers: (projectId: string) => queryOptions({ queryKey: queryKeys.projectMembers(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectMembers(projectId)) }),
  projectTypes: (projectId: string) => queryOptions({ queryKey: queryKeys.projectTypes(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectTicketTypes(projectId)) }),
  projectWorkflow: (projectId: string) => queryOptions({ queryKey: queryKeys.projectWorkflow(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectWorkflow(projectId)) }),
  /** How many active or suspended automation rules of the Project mention one of these transitions (read only when a State is about to be deleted). */
  workflowStateRules: (workspaceId: string, projectId: string, transitionIds: string[]) =>
    queryOptions({
      queryKey: queryKeys.workflowStateRules(workspaceId, projectId, transitionIds.join(',')),
      queryFn: async ({ signal }) => {
        const listed = await withSignal(signal, () => api.listAutomationRules(workspaceId, { projectId }))
        const live = listed.rules.filter((rule) => rule.state === 'ACTIVE' || rule.state === 'SUSPENDED').slice(0, 50)
        const details = await Promise.all(live.map((rule) => withSignal(signal, () => api.getAutomationRule(rule.id))))
        return details.filter((detail) => transitionIds.some((id) => JSON.stringify(detail).includes(id))).length
      },
    }),
  projectPermissions: (projectId: string) => queryOptions({ queryKey: queryKeys.projectPermissions(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectPermissions(projectId)) }),
  projectTeamMembers: (projectId: string, teamId: string) => queryOptions({ queryKey: queryKeys.projectTeamMembers(projectId, teamId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectTeamMembers(projectId, teamId)) }),
  projectPins: (projectId: string) => queryOptions({ queryKey: queryKeys.projectPins(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectPins(projectId)) }),
  /** The trash a page at a time, searched, filtered and sorted by the server over the whole trash. */
  projectTrash: (projectId: string, list: { q: string; archived: boolean | null; sort: TrashSort }) => infiniteQueryOptions({
    queryKey: queryKeys.projectTrashPages(projectId, list),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.listProjectTrash(projectId, { q: list.q.trim() || undefined, archived: list.archived ?? undefined, sort: list.sort, cursor: pageParam, limit: LIFECYCLE_PAGE })),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
  /** The archive a page at a time, searched, filtered and sorted by the server over every archived Ticket the person may see. */
  projectArchive: (projectId: string, list: { q: string; kind: string; sort: ArchiveSort }) => infiniteQueryOptions({
    queryKey: queryKeys.projectArchivePages(projectId, list),
    queryFn: ({ pageParam, signal }) => withSignal(signal, () => api.listProjectArchive(projectId, { q: list.q.trim() || undefined, kind: list.kind || undefined, sort: list.sort, cursor: pageParam, limit: LIFECYCLE_PAGE })),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  }),
  sprintArchiveSchedule: (sprintId: string) => queryOptions({ queryKey: queryKeys.sprintArchiveSchedule(sprintId), queryFn: ({ signal }) => withSignal(signal, () => api.getSprintArchiveSchedule(sprintId)) }),
  projectSchedule: (projectId: string) => queryOptions({ queryKey: queryKeys.projectSchedule(projectId), queryFn: ({ signal }) => loadSchedule(projectId, signal) }),
  projectCalendar: (projectId: string) => queryOptions({ queryKey: queryKeys.projectCalendar(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectCalendar(projectId)) }),
  projectVelocity: (projectId: string) => queryOptions({ queryKey: queryKeys.projectVelocity(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectVelocity(projectId)) }),
  projectStatusSummary: (projectId: string) =>
    queryOptions({ queryKey: queryKeys.projectStatusSummary(projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getProjectStatusSummary(projectId)) }),
  sprintReport: (sprintId: string) => queryOptions({ queryKey: queryKeys.sprintReport(sprintId), queryFn: ({ signal }) => withSignal(signal, () => api.getSprintReport(sprintId)) }),
  sprintResults: (sprintId: string) => queryOptions({ queryKey: queryKeys.sprintResults(sprintId), queryFn: ({ signal }) => withSignal(signal, () => api.getSprintResults(sprintId)) }),
  sprintPreview: (sprintId: string) => queryOptions({ queryKey: queryKeys.sprintPreview(sprintId), queryFn: ({ signal }) => withSignal(signal, () => api.getSprintClosePreview(sprintId)) }),
  ticket: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticket(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicket(ticketId)) }),
  ticketChildren: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticketChildren(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketChildren(ticketId)) }),
  childCandidates: (ticketId: string, q: string) => queryOptions({ queryKey: queryKeys.childCandidates(ticketId, q), queryFn: ({ signal }) => withSignal(signal, () => api.getChildCandidates(ticketId, { q })), staleTime: 0, gcTime: 0 }),
  ticketComments: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticketComments(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketComments(ticketId)) }),
  ticketAttachments: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticketAttachments(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketAttachments(ticketId)) }),
  ticketDependencies: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticketDependencies(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketDependencies(ticketId)) }),
  ticketSnapshot: (ticketId: string, revisionNo: number) =>
    queryOptions({ queryKey: queryKeys.ticketSnapshot(ticketId, revisionNo), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketRevision(ticketId, revisionNo, { snapshot: true })) }),
  ticketRevision: (ticketId: string, revisionNo: number) =>
    queryOptions({ queryKey: queryKeys.ticketRevision(ticketId, revisionNo), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketRevision(ticketId, revisionNo)) }),

  // Docs
  docTree: (workspaceId: string, projectId?: string | null) =>
    queryOptions({
      queryKey: queryKeys.docTree(workspaceId, projectId),
      queryFn: async ({ client, signal }) => {
        if (projectId) await waitForProjectRestore(client, projectId, signal)
        return withSignal(signal, () => api.getDocTree(workspaceId, projectId ?? undefined))
      },
      // A Project's side list starts this read before its Docs chunk is there (PFI-176) and watches it as long as the Project is open;
      // the tree it then mounts uses that answer, unless the read was marked old. The Workspace's tree may be in the cache from a
      // screen that is gone and from before a page was made, so a list that mounts reads it again, however recent ('always'). Not
      // beside another list that is on screen and reading: every notice is read for that one, and the parts of one Doc screen mount
      // one after the other (side list, tree, path of the page), which read the tree once each (PFI-344).
      refetchOnMount: projectId
        ? (query) => query.getObserversCount() <= 1 || query.state.isInvalidated
        : (query) => (keptByAnother(query) ? false : 'always'),
      staleTime: currentFor(COVERED_STALE_MS),
    }),
  doc: (docId: string) => queryOptions({ queryKey: queryKeys.doc(docId), queryFn: ({ signal }) => withSignal(signal, () => api.getDoc(docId)) }),
  /** The Workspace's Doc trash: the pages the person may read that were moved there. */
  docTrash: (workspaceId: string, projectId?: string | null) =>
    queryOptions({ queryKey: queryKeys.docTrash(workspaceId, projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocTrash(workspaceId, { projectId: projectId ?? undefined })) }),
  docRestorePlaces: (docId: string, q: string) =>
    queryOptions({ queryKey: queryKeys.docRestorePlaces(docId, q), queryFn: ({ signal }) => withSignal(signal, () => api.getDocRestorePlaces(docId, q || undefined)) }),
  docPurgePreview: (docId: string) =>
    queryOptions({ queryKey: queryKeys.docPurgePreview(docId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocPurgePreview(docId)), gcTime: 0 }),
  docVersion: (docId: string, versionNo: number) => queryOptions({ queryKey: queryKeys.docVersion(docId, versionNo), queryFn: ({ signal }) => withSignal(signal, () => api.getDocVersion(docId, versionNo)) }),
  docParticipants: (docId: string) => queryOptions({ queryKey: queryKeys.docParticipants(docId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocParticipants(docId)) }),
  docComments: (docId: string) => queryOptions({ queryKey: queryKeys.docComments(docId), queryFn: ({ signal }) => loadDocComments(docId, signal) }),
  docConflicts: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.docConflicts(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocProjectConflicts(workspaceId)) }),
  docHome: (workspaceId: string, projectId?: string | null) =>
    queryOptions({ queryKey: queryKeys.docHome(workspaceId, projectId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocHome(workspaceId, projectId ?? undefined)) }),
  docRecent: (workspaceId: string, projectId?: string | null, limit = 8) =>
    queryOptions({ queryKey: [...queryKeys.docRecent(workspaceId, projectId), limit], queryFn: ({ signal }) => withSignal(signal, () => readFilled((cursor) => api.getDocRecent(workspaceId, { projectId: projectId ?? undefined, limit, cursor }))) }),
  /** The first page of what I opened lately (PFI-149); `more` pages are read by cursor on the Recent visits page. */
  recentVisits: (workspaceId: string, kind?: RecentVisitKind | null, limit = 50) =>
    queryOptions({ queryKey: queryKeys.recentVisits(workspaceId, kind, limit), queryFn: ({ signal }) => withSignal(signal, () => api.getRecentVisits(workspaceId, { kind: kind ?? undefined, limit })) }),
  recentVisitSettings: (workspaceId: string) =>
    queryOptions({ queryKey: queryKeys.recentVisitSettings(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getRecentVisitSettings(workspaceId)) }),
  docActivity: (workspaceId: string, projectId?: string | null, limit = 8) =>
    queryOptions({ queryKey: [...queryKeys.docActivity(workspaceId, projectId), limit], queryFn: ({ signal }) => withSignal(signal, () => readFilled((cursor) => api.getDocActivity(workspaceId, { projectId: projectId ?? undefined, limit, cursor }))) }),
  docTemplate: (workspaceId: string, templateId: string) =>
    queryOptions({ queryKey: queryKeys.docTemplate(workspaceId, templateId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocTemplate(workspaceId, templateId)) }),
  docTemplates: (workspaceId: string) => queryOptions({ queryKey: queryKeys.docTemplates(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getDocTemplates(workspaceId)) }),
  ticketWatchers: (ticketId: string) => queryOptions({ queryKey: queryKeys.ticketWatchers(ticketId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketWatchers(ticketId)) }),
  ticketFieldSettings: (workspaceId: string) => queryOptions({ queryKey: queryKeys.ticketFieldSettings(workspaceId), queryFn: ({ signal }) => withSignal(signal, () => api.getTicketFieldSettings(workspaceId)) }),
}
