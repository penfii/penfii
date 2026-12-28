import type { SprintArchiveChoice, BulkChange, BulkResult, CalendarDefinition, EstimateUnit, ProjectCalendar, ProjectCalendarView, ProjectSchedule, ProjectStatusSummary, SprintReport, VelocityReport, ScopeDataset, ScopeLens, SprintClosePreview, SprintResults, ProjectPlanning, PlanningDeleteBody, PlanningDeletePreview, Sprint } from '@penfii/contracts'
import { request } from '../transport'

export const planningApi = {
    /** Project admin: the estimate unit. NONE to a unit is always allowed; other changes need no ACTIVE Sprint. */
    setProjectEstimateUnit(projectId: string, estimateUnit: EstimateUnit): Promise<{ id: string; estimateUnit: EstimateUnit }> {
      return request(`/v1/projects/${projectId}`, { method: 'PATCH', body: { estimateUnit } }) as Promise<{ id: string; estimateUnit: EstimateUnit }>
    },
    getProjectCalendar(projectId: string): Promise<ProjectCalendarView> {
      return request(`/v1/projects/${projectId}/calendar`) as Promise<ProjectCalendarView>
    },
    /** `expectedVersion` 0 creates the calendar; otherwise it is the version that was read. */
    putProjectCalendar(projectId: string, body: { expectedVersion: number; timeZone: string; definition: CalendarDefinition }): Promise<ProjectCalendar> {
      return request(`/v1/projects/${projectId}/calendar`, { method: 'PUT', body }) as Promise<ProjectCalendar>
    },
    getProjectPlanning(projectId: string): Promise<ProjectPlanning> {
      return request(`/v1/projects/${projectId}/planning`) as Promise<ProjectPlanning>
    },
    planningDeletePreview(kind: 'sprints' | 'milestones', id: string): Promise<PlanningDeletePreview> {
      return request(`/v1/${kind}/${id}/delete-preview`) as Promise<PlanningDeletePreview>
    },
    async deletePlanningItem(kind: 'sprints' | 'milestones', id: string, body: PlanningDeleteBody): Promise<void> {
      await request(`/v1/${kind}/${id}`, { method: 'DELETE', body })
    },
    createSprint(
      projectId: string,
      body: { name: string; goal?: string | null; startsOn: string; endsOn: string; timeZone?: string; estimateUnit?: EstimateUnit },
      idempotencyKey: string,
    ): Promise<Sprint> {
      return request(`/v1/projects/${projectId}/sprints`, { method: 'POST', body, idempotencyKey }) as Promise<Sprint>
    },
    updateSprint(sprintId: string, body: { expectedVersion: number; goal?: string | null }): Promise<Sprint> {
      return request(`/v1/sprints/${sprintId}`, { method: 'PATCH', body }) as Promise<Sprint>
    },
    sprintCommand(sprintId: string, command: 'start' | 'complete' | 'cancel', expectedVersion: number, idempotencyKey: string, carryToSprintId?: string | null, archive?: SprintArchiveChoice): Promise<Sprint> {
      const complete = command === 'complete'
      const body = {
        expectedVersion,
        ...(complete && carryToSprintId ? { carryToSprintId } : {}),
        ...(complete && archive?.mode === 'IMMEDIATE' ? { archive: 'IMMEDIATE' } : {}),
        ...(complete && archive?.mode === 'AT' ? { archive: 'AT', archiveAt: archive.at } : {}),
      }
      return request(`/v1/sprints/${sprintId}/commands/${command}`, { method: 'POST', body, idempotencyKey }) as Promise<Sprint>
    },
    getSprintClosePreview(sprintId: string): Promise<SprintClosePreview> {
      return request(`/v1/sprints/${sprintId}/close-preview`) as Promise<SprintClosePreview>
    },
    /** Figures computed on request for the Tickets the caller can see; nothing is cached on the server. */
    getSprintReport(sprintId: string): Promise<SprintReport> {
      return request(`/v1/sprints/${sprintId}/report`) as Promise<SprintReport>
    },
    /** The Tickets of a Project with their schedules, for the Gantt; one page of up to 1000. */
    getProjectSchedule(projectId: string, query: { channelId?: string; cursor?: string; limit?: number } = {}): Promise<ProjectSchedule> {
      return request(`/v1/projects/${projectId}/schedule`, { query }) as Promise<ProjectSchedule>
    },
    getProjectVelocity(projectId: string, limit?: number): Promise<VelocityReport> {
      return request(`/v1/projects/${projectId}/velocity`, limit ? { query: { limit } } : {}) as Promise<VelocityReport>
    },
    getProjectStatusSummary(projectId: string): Promise<ProjectStatusSummary> {
      return request(`/v1/projects/${projectId}/status-summary`) as Promise<ProjectStatusSummary>
    },
    getSprintResults(sprintId: string): Promise<SprintResults> {
      return request(`/v1/sprints/${sprintId}/results`) as Promise<SprintResults>
    },
    /** `projectIds` narrows the Tickets on the server before the 1000-Ticket cap. */
    getScopeDataset(workspaceId: string, scope: { kind: 'TEAM'; teamId: string } | { kind: 'WORKSPACE' }, lens: ScopeLens = 'ALL', projectIds: string[] = []): Promise<ScopeDataset> {
      const base = scope.kind === 'TEAM' ? { scope: 'TEAM', teamId: scope.teamId, lens } : { scope: 'WORKSPACE', lens }
      const query = projectIds.length > 0 ? { ...base, projects: projectIds.join(',') } : base
      return request(`/v1/workspaces/${workspaceId}/work`, { query }) as Promise<ScopeDataset>
    },
    bulkTickets(workspaceId: string, ticketIds: string[], change: BulkChange, idempotencyKey: string): Promise<BulkResult> {
      return request(`/v1/workspaces/${workspaceId}/tickets/bulk`, { method: 'POST', body: { ticketIds, change }, idempotencyKey }) as Promise<BulkResult>
    },
}
