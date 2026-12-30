import type { ChildCandidates, LabelGroup, TicketTemplate, CopyInclude, CopyTicketResult, TicketMirror, MoveTicketInput, MoveTicketResult, TicketFieldSettings, TicketWatchers, TrashPage, TrashSort, ArchivePage, ArchiveSort, SprintArchiveSchedule, EstimateInput, ScheduleInput, ArchivedSpace, ViewLayout, Milestone, MovePlacement, ProjectView, TicketDependencies, ViewDefinition, ProjectBoard, BoardCards, ActivityPage, HierarchyKind, ProjectMember, RestoredTicket, RevisionDetail, RevisionPage, Ticket, TicketLabel, TicketAttachment, TicketComment, TicketType, WorkflowState } from '@penfii/contracts'
import type { TransitionExtra, TicketTemplateBody } from '../types'
import { isRecord, pageQuery, request } from '../transport'
import { itemsOf } from '../normalize'

export const ticketsApi = {
    /** A page of the Project's trash; without a query the 500 most recently trashed. */
    listProjectTrash(projectId: string, query: { q?: string; archived?: boolean; sort?: TrashSort; cursor?: string; limit?: number } = {}): Promise<TrashPage> {
      return request(`/v1/projects/${projectId}/trash`, { query }) as Promise<TrashPage>
    },
    trashTicket(ticketId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/commands/trash`, { method: 'POST', body: {} }).then(() => undefined)
    },
    restoreTicketFromTrash(ticketId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/commands/restore-from-trash`, { method: 'POST', body: {} }).then(() => undefined)
    },
    /** The archived Projects and channels (not those in the trash) the person runs, newest first. */
    async listSpaceArchive(workspaceId: string): Promise<ArchivedSpace[]> {
      return itemsOf<ArchivedSpace>(await request(`/v1/workspaces/${workspaceId}/space-archive`))
    },
    /** A page of the trashed Tickets of every Project of the Workspace the person administers (PFI-194). */
    listWorkspaceTicketTrash(workspaceId: string, query: { q?: string; archived?: boolean; sort?: TrashSort; projectId?: string; cursor?: string; limit?: number } = {}): Promise<TrashPage> {
      return request(`/v1/workspaces/${workspaceId}/ticket-trash`, { query }) as Promise<TrashPage>
    },
    /** A page of the archived Tickets of every Project of the Workspace the person administers (PFI-194). */
    listWorkspaceTicketArchive(workspaceId: string, query: { q?: string; kind?: string; sort?: ArchiveSort; projectId?: string; cursor?: string; limit?: number } = {}): Promise<ArchivePage> {
      return request(`/v1/workspaces/${workspaceId}/ticket-archive`, { query }) as Promise<ArchivePage>
    },
    /** A page of the Project's archive; without a query the newest 500. */
    listProjectArchive(projectId: string, query: { q?: string; kind?: string; sort?: ArchiveSort; cursor?: string; limit?: number } = {}): Promise<ArchivePage> {
      return request(`/v1/projects/${projectId}/archive`, { query }) as Promise<ArchivePage>
    },
    /** A copy of the Ticket in `targetProjectId`; `include` names what to carry besides title and text. */
    copyTicket(ticketId: string, body: { targetProjectId: string; title?: string; include?: Partial<CopyInclude>; statusId?: string }, idempotencyKey: string): Promise<CopyTicketResult> {
      return request(`/v1/tickets/${ticketId}/commands/copy`, { method: 'POST', body, idempotencyKey }) as Promise<CopyTicketResult>
    },
    /** Where the Ticket is also shown as a card on other Projects' Boards (only the placements the caller may see). */
    async listTicketMirrors(ticketId: string): Promise<TicketMirror[]> {
      return ((await request(`/v1/tickets/${ticketId}/mirrors`)) as { items: TicketMirror[] }).items
    },
    /** Shows the Ticket on another Project's Board; it is not copied and counts nothing there. */
    addTicketMirror(ticketId: string, body: { projectId: string; statusId: string }, idempotencyKey: string): Promise<TicketMirror> {
      return request(`/v1/tickets/${ticketId}/mirrors`, { method: 'POST', body, idempotencyKey }) as Promise<TicketMirror>
    },
    /** Puts a Mirror in another column of its own Board. Not a status change of the Ticket. */
    placeTicketMirror(ticketId: string, mirrorId: string, body: { statusId?: string; placement?: { afterId?: string; beforeId?: string; position?: 'first' | 'last' }; expectedVersion?: number }, idempotencyKey: string): Promise<TicketMirror> {
      return request(`/v1/tickets/${ticketId}/mirrors/${mirrorId}`, { method: 'PATCH', body, idempotencyKey }) as Promise<TicketMirror>
    },
    /** Takes one placement away; the Ticket stays. */
    async removeTicketMirror(ticketId: string, mirrorId: string, idempotencyKey: string): Promise<void> {
      await request(`/v1/tickets/${ticketId}/mirrors/${mirrorId}`, { method: 'DELETE', idempotencyKey })
    },
    /** Moves the Ticket to another Project; with `dryRun` it returns the plan (choices needed, links lost) and writes nothing. */
    moveTicketToProject(ticketId: string, body: MoveTicketInput, idempotencyKey: string): Promise<MoveTicketResult> {
      return request(`/v1/tickets/${ticketId}/commands/move-to-project`, { method: 'POST', body, idempotencyKey }) as Promise<MoveTicketResult>
    },
    /** A Ticket by its current or a previous key; `matchedBy` says which. */
    getTicketByKey(workspaceId: string, key: string): Promise<{ ticket: Ticket; requestedKey: string; matchedBy: 'CURRENT' | 'PREVIOUS' }> {
      return request(`/v1/workspaces/${workspaceId}/tickets/by-key/${encodeURIComponent(key)}`) as Promise<{ ticket: Ticket; requestedKey: string; matchedBy: 'CURRENT' | 'PREVIOUS' }>
    },
    getTicketWatchers(ticketId: string): Promise<TicketWatchers> {
      return request(`/v1/tickets/${ticketId}/watchers`) as Promise<TicketWatchers>
    },
    addTicketWatcher(ticketId: string, userId: string): Promise<TicketWatchers> {
      return request(`/v1/tickets/${ticketId}/watchers`, { method: 'POST', body: { userId } }) as Promise<TicketWatchers>
    },
    removeTicketWatcher(ticketId: string, userId: string): Promise<TicketWatchers> {
      return request(`/v1/tickets/${ticketId}/watchers/${userId}`, { method: 'DELETE' }) as Promise<TicketWatchers>
    },
    getTicketFieldSettings(workspaceId: string): Promise<TicketFieldSettings> {
      return request(`/v1/workspaces/${workspaceId}/ticket-field-settings`) as Promise<TicketFieldSettings>
    },
    putTicketFieldSettings(workspaceId: string, expectedVersion: number, groups: { key: string; fields: { key: string; visible: boolean }[] }[]): Promise<TicketFieldSettings> {
      return request(`/v1/workspaces/${workspaceId}/ticket-field-settings`, { method: 'PUT', body: { expectedVersion, groups } }) as Promise<TicketFieldSettings>
    },
    archiveTicket(ticketId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/commands/archive`, { method: 'POST', body: {} }).then(() => undefined)
    },
    unarchiveTicket(ticketId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/commands/unarchive`, { method: 'POST', body: {} }).then(() => undefined)
    },
    getSprintArchiveSchedule(sprintId: string): Promise<SprintArchiveSchedule | null> {
      return request(`/v1/sprints/${sprintId}/archive-schedule`).then((payload) => (isRecord(payload) ? ((payload.schedule ?? null) as SprintArchiveSchedule | null) : null))
    },
    rescheduleSprintArchive(sprintId: string, expectedVersion: number, archiveAt: string): Promise<SprintArchiveSchedule> {
      return request(`/v1/sprints/${sprintId}/archive-schedule`, { method: 'PUT', body: { expectedVersion, archiveAt } }) as Promise<SprintArchiveSchedule>
    },
    cancelSprintArchive(sprintId: string, expectedVersion: number): Promise<SprintArchiveSchedule> {
      return request(`/v1/sprints/${sprintId}/archive-schedule`, { method: 'DELETE', body: { expectedVersion } }) as Promise<SprintArchiveSchedule>
    },
    purgeTicket(ticketId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/commands/purge`, { method: 'POST', body: {} }).then(() => undefined)
    },
    getProjectBoard(projectId: string): Promise<ProjectBoard> {
      return request(`/v1/projects/${projectId}/board`) as Promise<ProjectBoard>
    },
    /** The cards of some Tickets as the Board lists them now, with those their change can change too (PFI-221). */
    getProjectBoardCards(projectId: string, ticketIds: string[]): Promise<BoardCards> {
      return request(`/v1/projects/${projectId}/board/cards?ids=${ticketIds.join(',')}`) as Promise<BoardCards>
    },
    getTicket(ticketId: string): Promise<Ticket> {
      return request(`/v1/tickets/${ticketId}`) as Promise<Ticket>
    },
    getTicketRevisions(ticketId: string, page: { limit?: number; before?: number | null } = {}): Promise<RevisionPage> {
      return request(`/v1/tickets/${ticketId}/revisions`, { query: pageQuery(page.limit, page.before) }) as Promise<RevisionPage>
    },
    /** `snapshot`: also the fields and description as that revision stored them. */
    getTicketRevision(ticketId: string, revisionNo: number, options: { snapshot?: boolean } = {}): Promise<RevisionDetail> {
      return request(`/v1/tickets/${ticketId}/revisions/${String(revisionNo)}`, options.snapshot ? { query: { include: 'snapshot' } } : {}) as Promise<RevisionDetail>
    },
    getTicketActivity(ticketId: string, page: { limit?: number; before?: string | null } = {}): Promise<ActivityPage> {
      return request(`/v1/tickets/${ticketId}/activity`, { query: pageQuery(page.limit, page.before) }) as Promise<ActivityPage>
    },
    listTicketTemplates(projectId: string): Promise<TicketTemplate[]> {
      return request(`/v1/projects/${projectId}/ticket-templates`) as Promise<TicketTemplate[]>
    },
    getTicketTemplate(templateId: string): Promise<TicketTemplate> {
      return request(`/v1/ticket-templates/${templateId}`) as Promise<TicketTemplate>
    },
    createTicketTemplate(projectId: string, body: TicketTemplateBody, idempotencyKey: string): Promise<TicketTemplate> {
      return request(`/v1/projects/${projectId}/ticket-templates`, { method: 'POST', body, idempotencyKey }) as Promise<TicketTemplate>
    },
    updateTicketTemplate(templateId: string, body: Partial<TicketTemplateBody> & { expectedVersion: number }): Promise<TicketTemplate> {
      return request(`/v1/ticket-templates/${templateId}`, { method: 'PATCH', body }) as Promise<TicketTemplate>
    },
    deleteTicketTemplate(templateId: string, expectedVersion: number): Promise<void> {
      return request(`/v1/ticket-templates/${templateId}`, { method: 'DELETE', query: { expectedVersion } }).then(() => undefined)
    },
    listLabelGroups(projectId: string): Promise<LabelGroup[]> {
      return request(`/v1/projects/${projectId}/label-groups`) as Promise<LabelGroup[]>
    },
    createLabelGroup(projectId: string, body: { name: string; selection?: LabelGroup['selection'] }, idempotencyKey: string): Promise<LabelGroup> {
      return request(`/v1/projects/${projectId}/label-groups`, { method: 'POST', body, idempotencyKey }) as Promise<LabelGroup>
    },
    updateLabelGroup(groupId: string, body: { expectedVersion: number; name?: string; selection?: LabelGroup['selection']; position?: number }): Promise<LabelGroup> {
      return request(`/v1/label-groups/${groupId}`, { method: 'PATCH', body }) as Promise<LabelGroup>
    },
    deleteLabelGroup(groupId: string, expectedVersion: number): Promise<void> {
      return request(`/v1/label-groups/${groupId}`, { method: 'DELETE', query: { expectedVersion } }).then(() => undefined)
    },
    moveLabel(labelId: string, groupId: string | null): Promise<TicketLabel> {
      return request(`/v1/labels/${labelId}/commands/move`, { method: 'POST', body: { groupId } }) as Promise<TicketLabel>
    },
    getChildCandidates(ticketId: string, params: { q?: string; limit?: number } = {}): Promise<ChildCandidates> {
      return request(`/v1/tickets/${ticketId}/child-candidates`, { query: { q: params.q || undefined, limit: params.limit } }) as Promise<ChildCandidates>
    },
    getTicketChildren(ticketId: string): Promise<Ticket[]> {
      return request(`/v1/tickets/${ticketId}/children`) as Promise<Ticket[]>
    },
    getProjectMembers(projectId: string): Promise<ProjectMember[]> {
      return request(`/v1/projects/${projectId}/members`) as Promise<ProjectMember[]>
    },
    /** The active members of a Team linked to the Project, by name, for a Project admin choosing people. */
    getProjectTeamMembers(projectId: string, teamId: string): Promise<ProjectMember[]> {
      return request(`/v1/projects/${projectId}/teams/${teamId}/members`) as Promise<ProjectMember[]>
    },
    getProjectTicketTypes(projectId: string): Promise<TicketType[]> {
      return request(`/v1/projects/${projectId}/ticket-types`) as Promise<TicketType[]>
    },
    restoreTicket(
      ticketId: string,
      body: { expectedRevision: number; sourceRevision: number; fields: string[] },
      idempotencyKey: string,
    ): Promise<RestoredTicket> {
      return request(`/v1/tickets/${ticketId}/commands/restore`, { method: 'POST', body, idempotencyKey }) as Promise<RestoredTicket>
    },
    getProjectLabels(projectId: string): Promise<TicketLabel[]> {
      return request(`/v1/projects/${projectId}/labels`) as Promise<TicketLabel[]>
    },
    createProjectLabel(projectId: string, body: { name: string; color?: string | null }): Promise<TicketLabel> {
      return request(`/v1/projects/${projectId}/labels`, { method: 'POST', body }) as Promise<TicketLabel>
    },
    createTicket(projectId: string, body: {
      title: string
      descriptionMd?: string
      hierarchyKind?: HierarchyKind
      parentId?: string | null
      channelId?: string | null
      statusId?: string | null
      assigneeId?: string | null
      requesterId?: string
      priority?: string | null
      dueOn?: string | null
      labelIds?: string[]
      typeId?: string | null
      estimate?: EstimateInput | null
      schedule?: ScheduleInput | null
      fileIds?: string[]
      /** The chat message the Ticket is made from; the server derives its conversation and thread. */
      originMessageId?: string
      /** The Doc (or Doc comment) the title, quote and link came from; the server checks the Project may receive it. */
      derivedFrom?: { docId: string; commentId?: string }
    }, idempotencyKey: string): Promise<Ticket> {
      return request(`/v1/projects/${projectId}/tickets`, { method: 'POST', body, idempotencyKey }) as Promise<Ticket>
    },
    updateTicket(ticketId: string, body: {
      expectedRevision: number
      title?: string
      descriptionMd?: string
      assigneeId?: string | null
      requesterId?: string
      priority?: string | null
      dueOn?: string | null
      labelIds?: string[]
      parentId?: string | null
      typeId?: string | null
      /** `null` clears the estimate; omitted leaves it. */
      estimate?: EstimateInput | null
      /** `null` clears the schedule; a schedule replaces the whole schedule. */
      schedule?: ScheduleInput | null
    }, idempotencyKey: string): Promise<Ticket> {
      return request(`/v1/tickets/${ticketId}`, { method: 'PATCH', body, idempotencyKey }) as Promise<Ticket>
    },
    moveTicket(
      ticketId: string,
      body: MovePlacement & { expectedRevision?: number; statusId?: string } & TransitionExtra,
      idempotencyKey: string,
    ): Promise<Ticket> {
      return request(`/v1/tickets/${ticketId}/commands/move`, { method: 'POST', body, idempotencyKey }) as Promise<Ticket>
    },
    updateWorkflowState(
      projectId: string,
      stateId: string,
      body: {
        expectedWorkflowVersion: number
        wipLimit?: number | null
        name?: string
        category?: WorkflowState['category']
        position?: number
        isInitial?: boolean
      },
    ): Promise<{ version: number; state: WorkflowState }> {
      return request(`/v1/projects/${projectId}/workflow/states/${stateId}`, { method: 'PATCH', body }) as Promise<{ version: number; state: WorkflowState }>
    },
    createWorkflowState(
      projectId: string,
      body: { expectedWorkflowVersion: number; name: string; category: WorkflowState['category']; position: number; isInitial?: boolean },
    ): Promise<{ version: number; state: WorkflowState }> {
      return request(`/v1/projects/${projectId}/workflow/states`, { method: 'POST', body }) as Promise<{ version: number; state: WorkflowState }>
    },
    deleteWorkflowState(projectId: string, stateId: string, expectedWorkflowVersion: number): Promise<{ version: number }> {
      return request(`/v1/projects/${projectId}/workflow/states/${stateId}?expectedWorkflowVersion=${String(expectedWorkflowVersion)}`, { method: 'DELETE' }) as Promise<{ version: number }>
    },
    getProjectViews(projectId: string): Promise<ProjectView[]> {
      return request(`/v1/projects/${projectId}/views`) as Promise<ProjectView[]>
    },
    createProjectView(
      projectId: string,
      body: { name: string; scope: 'PERSONAL' | 'PROJECT'; layout?: ViewLayout; definition: ViewDefinition },
      idempotencyKey: string,
    ): Promise<ProjectView> {
      return request(`/v1/projects/${projectId}/views`, { method: 'POST', body, idempotencyKey }) as Promise<ProjectView>
    },
    /** The caller's own Views for a Team or for the whole Workspace. */
    getWideViews(workspaceId: string, target: { kind: 'TEAM'; teamId: string } | { kind: 'WORKSPACE' }): Promise<ProjectView[]> {
      const query = target.kind === 'TEAM' ? { targetKind: 'TEAM', teamId: target.teamId } : { targetKind: 'WORKSPACE' }
      return request(`/v1/workspaces/${workspaceId}/views`, { query }) as Promise<ProjectView[]>
    },
    createWideView(
      workspaceId: string,
      body: { targetKind: 'TEAM' | 'WORKSPACE'; teamId?: string; name: string; layout: ViewLayout; definition: ViewDefinition },
      idempotencyKey: string,
    ): Promise<ProjectView> {
      return request(`/v1/workspaces/${workspaceId}/views`, { method: 'POST', body, idempotencyKey }) as Promise<ProjectView>
    },
    updateProjectView(viewId: string, body: { expectedVersion: number; name?: string; layout?: ViewLayout; definition?: ViewDefinition }): Promise<ProjectView> {
      return request(`/v1/views/${viewId}`, { method: 'PATCH', body }) as Promise<ProjectView>
    },
    deleteProjectView(viewId: string, expectedVersion: number): Promise<void> {
      return request(`/v1/views/${viewId}`, { method: 'DELETE', query: { expectedVersion } }).then(() => undefined)
    },
    getTicketDependencies(ticketId: string): Promise<TicketDependencies> {
      return request(`/v1/tickets/${ticketId}/dependencies`) as Promise<TicketDependencies>
    },
    addTicketDependency(ticketId: string, predecessorId: string, idempotencyKey: string, kind: 'BLOCKS' | 'RELATED' = 'BLOCKS'): Promise<TicketDependencies> {
      return request(`/v1/tickets/${ticketId}/dependencies`, { method: 'POST', body: { predecessorId, kind }, idempotencyKey }) as Promise<TicketDependencies>
    },
    waiveDependency(dependencyId: string, reason: string, idempotencyKey: string): Promise<TicketDependencies> {
      return request(`/v1/dependencies/${dependencyId}/commands/waive`, { method: 'POST', body: { reason }, idempotencyKey }) as Promise<TicketDependencies>
    },
    restoreDependency(dependencyId: string, reason: string, idempotencyKey: string): Promise<TicketDependencies> {
      return request(`/v1/dependencies/${dependencyId}/commands/restore`, { method: 'POST', body: { reason }, idempotencyKey }) as Promise<TicketDependencies>
    },
    removeDependency(dependencyId: string): Promise<void> {
      return request(`/v1/dependencies/${dependencyId}`, { method: 'DELETE' }).then(() => undefined)
    },
    assignSprint(ticketId: string, sprintId: string | null, idempotencyKey: string): Promise<Ticket> {
      return request(`/v1/tickets/${ticketId}/commands/assign-sprint`, { method: 'POST', body: { sprintId }, idempotencyKey }) as Promise<Ticket>
    },
    createMilestone(
      projectId: string,
      body: { name: string; description?: string | null; targetOn?: string | null },
      idempotencyKey: string,
    ): Promise<Milestone> {
      return request(`/v1/projects/${projectId}/milestones`, { method: 'POST', body, idempotencyKey }) as Promise<Milestone>
    },
    updateMilestone(milestoneId: string, body: { expectedVersion: number; name?: string; description?: string | null; state?: Milestone['state'] }): Promise<Milestone> {
      return request(`/v1/milestones/${milestoneId}`, { method: 'PATCH', body }) as Promise<Milestone>
    },
    setTicketMilestones(ticketId: string, milestoneIds: string[], idempotencyKey: string): Promise<Ticket> {
      return request(`/v1/tickets/${ticketId}/commands/set-milestones`, { method: 'POST', body: { milestoneIds }, idempotencyKey }) as Promise<Ticket>
    },
    changeTicketStatus(ticketId: string, body: { expectedRevision: number; statusId: string } & TransitionExtra, idempotencyKey: string): Promise<Ticket> {
      return request(`/v1/tickets/${ticketId}/commands/change-status`, { method: 'POST', body, idempotencyKey }) as Promise<Ticket>
    },
    getTicketComments(ticketId: string): Promise<TicketComment[]> {
      return request(`/v1/tickets/${ticketId}/comments`) as Promise<TicketComment[]>
    },
    createTicketComment(ticketId: string, bodyMd: string, fileIds: string[] = [], idempotencyKey?: string): Promise<TicketComment> {
      return request(`/v1/tickets/${ticketId}/comments`, { method: 'POST', body: { bodyMd, fileIds }, idempotencyKey }) as Promise<TicketComment>
    },
    editTicketComment(ticketId: string, commentId: string, bodyMd: string, expectedVersion?: number, fileIds: string[] = []): Promise<TicketComment> {
      return request(`/v1/tickets/${ticketId}/comments/${commentId}`, { method: 'PATCH', body: { bodyMd, expectedVersion, ...(fileIds.length ? { fileIds } : {}) } }) as Promise<TicketComment>
    },
    deleteTicketComment(ticketId: string, commentId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/comments/${commentId}`, { method: 'DELETE' }).then(() => undefined)
    },
    getTicketAttachments(ticketId: string): Promise<TicketAttachment[]> {
      return request(`/v1/tickets/${ticketId}/attachments`) as Promise<TicketAttachment[]>
    },
    attachTicketFile(ticketId: string, fileId: string): Promise<TicketAttachment> {
      return request(`/v1/tickets/${ticketId}/attachments`, { method: 'POST', body: { fileId } }) as Promise<TicketAttachment>
    },
    deleteTicketAttachment(ticketId: string, attachmentId: string): Promise<void> {
      return request(`/v1/tickets/${ticketId}/attachments/${attachmentId}`, { method: 'DELETE' }).then(() => undefined)
    },
}
