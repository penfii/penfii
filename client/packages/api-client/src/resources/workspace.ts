import type { WorkspaceStorage, AdminRecovery, OffboardingImpact, ChannelWithoutManager, DocWithoutManager, ManagerRecovery, ProjectWithoutAdmin, AuditPage, InvitationSummary, TeamMember, TeamRole, WorkspaceMember, InvitationCreated, WorkspacePerson, Team, TeamProject, Department, Workspace } from '@penfii/contracts'
import type { McpPolicyInput, McpPolicy } from '../types'
import { ApiError, isRecord, request } from '../transport'
import { normalizeWorkspacePerson, normalizeWorkspace, itemsOf, normalizeList, normalizeTeam, normalizeDepartment, normalizeInvitation } from '../normalize'

export const workspaceApi = {
    listPeople(workspaceId: string): Promise<WorkspacePerson[]> {
      return request(`/v1/workspaces/${workspaceId}/people`).then((payload) => {
        if (!isRecord(payload) || !Array.isArray(payload.items)) {
          throw new ApiError(500, 'invalid_response', 'Expected people')
        }
        return payload.items.map(normalizeWorkspacePerson)
      })
    },
    listWorkspaces(): Promise<Workspace[]> {
      return request('/v1/workspaces').then((payload) => normalizeList(payload, ['workspaces', 'items'], normalizeWorkspace))
    },
    // Whether this person may create a workspace now: only while the instance has none (bootstrap).
    workspaceCreationOpen(): Promise<boolean> {
      return request('/v1/workspaces/creation').then((payload) => isRecord(payload) && payload.open === true)
    },
    createWorkspace(body: { name: string; timeZone: string }): Promise<Workspace> {
      return request('/v1/workspaces', { method: 'POST', body }).then(normalizeWorkspace)
    },
    createInvitation(
      workspaceId: string,
      body: { email: string; role: string; teamId?: string | null },
    ): Promise<InvitationCreated> {
      return request(`/v1/workspaces/${workspaceId}/invitations`, { method: 'POST', body }).then(normalizeInvitation)
    },
    /** Sends an open invitation again: a new link and expiry (the old link stops working), mailed when the server sends e-mail. */
    reissueInvitation(workspaceId: string, invitationId: string): Promise<InvitationCreated> {
      return request(`/v1/workspaces/${workspaceId}/invitations/${invitationId}/reissue`, { method: 'POST' }).then(normalizeInvitation)
    },
    listMembers(workspaceId: string): Promise<WorkspaceMember[]> {
      return request(`/v1/workspaces/${workspaceId}/members`).then((payload) => itemsOf<WorkspaceMember>(payload))
    },
    changeMemberRole(workspaceId: string, userId: string, role: 'OWNER' | 'ADMIN' | 'MEMBER'): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/members/${userId}`, { method: 'PATCH', body: { role } }).then(() => undefined)
    },
    removeMember(workspaceId: string, userId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/members/${userId}`, { method: 'DELETE' }).then(() => undefined)
    },
    setAccountDisabled(workspaceId: string, userId: string, disabled: boolean): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/members/${userId}/account`, { method: 'PUT', body: { disabled } }).then(() => undefined)
    },
    /** What removing the member, or disabling their account, would leave without an admin. Only informs. */
    getOffboardingImpact(workspaceId: string, userId: string): Promise<OffboardingImpact> {
      return request(`/v1/workspaces/${workspaceId}/members/${userId}/offboarding-impact`).then((payload) => payload as OffboardingImpact)
    },
    listProjectsWithoutAdmin(workspaceId: string): Promise<ProjectWithoutAdmin[]> {
      return request(`/v1/workspaces/${workspaceId}/projects-without-admin`).then((payload) => itemsOf<ProjectWithoutAdmin>(payload))
    },
    /** Names a direct admin for a Project that has none who can act. Needs a recent sign-in. */
    recoverProjectAdmin(projectId: string, userId: string): Promise<AdminRecovery> {
      return request(`/v1/projects/${projectId}/admin-recovery`, { method: 'POST', body: { userId } }).then((payload) => payload as AdminRecovery)
    },
    listChannelsWithoutManager(workspaceId: string): Promise<ChannelWithoutManager[]> {
      return request(`/v1/workspaces/${workspaceId}/channels-without-manager`).then((payload) => itemsOf<ChannelWithoutManager>(payload))
    },
    /** Names a manager for a private channel that has none who can act. Needs a recent sign-in. */
    recoverChannelManager(channelId: string, userId: string): Promise<ManagerRecovery> {
      return request(`/v1/channels/${channelId}/manager-recovery`, { method: 'POST', body: { userId } }).then((payload) => payload as ManagerRecovery)
    },
    listDocsWithoutManager(workspaceId: string): Promise<DocWithoutManager[]> {
      return request(`/v1/workspaces/${workspaceId}/docs-without-manager`).then((payload) => itemsOf<DocWithoutManager>(payload))
    },
    /** Names a manager for a Doc page that has none who can act. Needs a recent sign-in. */
    recoverDocManager(docId: string, userId: string): Promise<ManagerRecovery> {
      return request(`/v1/docs/${docId}/manager-recovery`, { method: 'POST', body: { userId } }).then((payload) => payload as ManagerRecovery)
    },
    listInvitations(workspaceId: string): Promise<InvitationSummary[]> {
      return request(`/v1/workspaces/${workspaceId}/invitations`).then((payload) => itemsOf<InvitationSummary>(payload))
    },
    revokeInvitation(workspaceId: string, invitationId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/invitations/${invitationId}`, { method: 'DELETE' }).then(() => undefined)
    },
    listTeamMembers(workspaceId: string, teamId: string): Promise<TeamMember[]> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/members`).then((payload) => itemsOf<TeamMember>(payload))
    },
    /** Puts a person in the Team with a role, or changes the role of someone already in it. */
    /** `expectedRole` is the role the person saw (`null`: not a member); left out, the write overwrites. */
    addTeamMember(workspaceId: string, teamId: string, userId: string, role: TeamRole, expectedRole?: TeamRole | null): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/members/${userId}`, { method: 'PUT', body: { role, expectedRole } }).then(() => undefined)
    },
    removeTeamMember(workspaceId: string, teamId: string, userId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/members/${userId}`, { method: 'DELETE' }).then(() => undefined)
    },
    listAudit(workspaceId: string, query: { action?: string; cursor?: string; limit?: number } = {}): Promise<AuditPage> {
      return request(`/v1/workspaces/${workspaceId}/audit`, { query }).then((payload) => {
        if (!isRecord(payload) || !Array.isArray(payload.items)) throw new ApiError(500, 'invalid_response', 'Expected an audit page')
        return { items: payload.items, nextCursor: typeof payload.nextCursor === 'string' ? payload.nextCursor : null } as AuditPage
      })
    },
    workspaceStorage(workspaceId: string): Promise<WorkspaceStorage> {
      return request(`/v1/workspaces/${workspaceId}/storage`) as Promise<WorkspaceStorage>
    },
    mcpPolicy(workspaceId: string): Promise<McpPolicy> {
      return request(`/v1/workspaces/${workspaceId}/mcp-policy`) as Promise<McpPolicy>
    },
    setMcpPolicy(workspaceId: string, body: McpPolicyInput & { expectedVersion?: number }): Promise<McpPolicy> {
      return request(`/v1/workspaces/${workspaceId}/mcp-policy`, { method: 'PUT', body }) as Promise<McpPolicy>
    },
    createTeam(workspaceId: string, body: { name: string; description?: string; members: Array<{ userId: string; role: TeamRole }> }): Promise<Team> {
      return request(`/v1/workspaces/${workspaceId}/teams`, { method: 'POST', body }).then(normalizeTeam)
    },
    updateWorkspace(workspaceId: string, body: { name?: string; timeZone?: string; expected?: { name?: string; timeZone?: string } }): Promise<Workspace> {
      return request(`/v1/workspaces/${workspaceId}`, { method: 'PATCH', body }) as Promise<Workspace>
    },
    renameTeam(workspaceId: string, teamId: string, name: string): Promise<Team> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}`, { method: 'PATCH', body: { name } }).then(normalizeTeam)
    },
    /** Name and/or description; a description of `null` or empty clears it. */
    updateTeam(workspaceId: string, teamId: string, body: { name?: string; description?: string | null; expected?: { name?: string; description?: string | null } }): Promise<Team> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}`, { method: 'PATCH', body }).then(normalizeTeam)
    },
    archiveTeam(workspaceId: string, teamId: string): Promise<Team> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/archive`, { method: 'POST' }).then(normalizeTeam)
    },
    restoreTeam(workspaceId: string, teamId: string): Promise<Team> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/restore`, { method: 'POST' }).then(normalizeTeam)
    },
    listTeamProjects(workspaceId: string, teamId: string): Promise<TeamProject[]> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/projects`).then((payload) => itemsOf<TeamProject>(payload))
    },
    listDepartments(workspaceId: string): Promise<Department[]> {
      return request(`/v1/workspaces/${workspaceId}/departments`).then((payload) => {
        if (!isRecord(payload) || !Array.isArray(payload.items)) {
          throw new ApiError(500, 'invalid_response', 'Expected departments')
        }
        return payload.items.map(normalizeDepartment)
      })
    },
    createDepartment(workspaceId: string, body: { name: string; parentId?: string | null }): Promise<Department> {
      return request(`/v1/workspaces/${workspaceId}/departments`, { method: 'POST', body }).then(normalizeDepartment)
    },
    updateDepartment(workspaceId: string, departmentId: string, body: { name: string; parentId: string | null; expected?: { name?: string; parentId?: string | null } }): Promise<Department> {
      return request(`/v1/workspaces/${workspaceId}/departments/${departmentId}`, { method: 'PATCH', body }).then(normalizeDepartment)
    },
    deleteDepartment(workspaceId: string, departmentId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/departments/${departmentId}`, { method: 'DELETE' }).then(() => undefined)
    },
    placeTeam(workspaceId: string, teamId: string, departmentId: string | null): Promise<Team> {
      return request(`/v1/workspaces/${workspaceId}/teams/${teamId}/department`, { method: 'PUT', body: { departmentId } }).then(normalizeTeam)
    },
}
