import type { ProjectRole, SpaceLifecycle, SpaceLifecycleCommand, SpaceLifecycleExpected, SpaceLifecycleState, ProjectJoinGuide, TrashedSpace, SpacePurgeImpact, SpacePurgeRequest, SpacePurgeResult, TrashSettings, TrashSettingsUpdate, ConversationCounts, PrefixCheck, Project, Space } from '@penfii/contracts'
import { request } from '../transport'
import { itemsOf, normalizeProject, normalizeSpace } from '../normalize'

export const spacesApi = {
    /** Gives a person a direct role in the Project, or changes it. */
    /** `expectedRole` is the role the person saw (`null`: no access); left out, the write overwrites. */
    setProjectGrant(projectId: string, userId: string, role: ProjectRole, expectedRole?: ProjectRole | null): Promise<void> {
      return request(`/v1/projects/${projectId}/grants/${userId}`, { method: 'PUT', body: { role, expectedRole } }).then(() => undefined)
    },
    removeProjectGrant(projectId: string, userId: string): Promise<void> {
      return request(`/v1/projects/${projectId}/grants/${userId}`, { method: 'DELETE' }).then(() => undefined)
    },
    /** A link records that the Team takes part in the Project; it gives its members no access. */
    linkProjectTeam(projectId: string, teamId: string): Promise<void> {
      return request(`/v1/projects/${projectId}/teams/${teamId}`, { method: 'PUT' }).then(() => undefined)
    },
    unlinkProjectTeam(projectId: string, teamId: string): Promise<void> {
      return request(`/v1/projects/${projectId}/teams/${teamId}`, { method: 'DELETE' }).then(() => undefined)
    },
    /** Lets the members of a linked Team into the Project with `role`; `null` ends it and keeps the link. */
    /** `expectedRole` is the participation the person saw (`null`: none); left out, the write overwrites. */
    setProjectTeamRole(projectId: string, teamId: string, role: ProjectRole | null, expectedRole?: ProjectRole | null): Promise<void> {
      return request(`/v1/projects/${projectId}/teams/${teamId}/participation`, { method: 'PUT', body: { role, expectedRole } }).then(() => undefined)
    },
    createProject(workspaceId: string, body: { name: string; teamIds: string[]; ticketPrefix?: string }): Promise<Project> {
      return request(`/v1/workspaces/${workspaceId}/projects`, { method: 'POST', body }).then(normalizeProject)
    },
    checkProjectPrefix(workspaceId: string, query: { name?: string; prefix?: string }): Promise<PrefixCheck> {
      return request(`/v1/workspaces/${workspaceId}/project-prefix`, { query }) as Promise<PrefixCheck>
    },
    /** Archive, unarchive, trash or restore a Project; `expectedState` refuses (409 `state_changed`) when it moved meanwhile. */
    projectLifecycle(projectId: string, command: SpaceLifecycleCommand, options: { expectedState?: SpaceLifecycleExpected; idempotencyKey?: string } = {}): Promise<SpaceLifecycle> {
      return request(`/v1/projects/${projectId}/commands/${command}`, { method: 'POST', body: options.expectedState ? { expectedState: options.expectedState } : {}, idempotencyKey: options.idempotencyKey }) as Promise<SpaceLifecycle>
    },
    channelLifecycle(channelId: string, command: SpaceLifecycleCommand, options: { expectedState?: SpaceLifecycleExpected; idempotencyKey?: string } = {}): Promise<SpaceLifecycle> {
      return request(`/v1/channels/${channelId}/commands/${command}`, { method: 'POST', body: options.expectedState ? { expectedState: options.expectedState } : {}, idempotencyKey: options.idempotencyKey }) as Promise<SpaceLifecycle>
    },
    /** What a link to a Project shows (archived, in the trash); 404 for anyone who may not see it or restore it from the trash. */
    getProjectLifecycle(projectId: string): Promise<SpaceLifecycleState> {
      return request(`/v1/projects/${projectId}/lifecycle`) as Promise<SpaceLifecycleState>
    },
    getChannelLifecycle(channelId: string): Promise<SpaceLifecycleState> {
      return request(`/v1/channels/${channelId}/lifecycle`) as Promise<SpaceLifecycleState>
    },
    /** The Projects and channels the person may restore from the trash. */
    listSpaceTrash(workspaceId: string): Promise<TrashedSpace[]> {
      return request(`/v1/workspaces/${workspaceId}/space-trash`).then((payload) => itemsOf<TrashedSpace>(payload))
    },
    /** What deleting a Project or channel in the trash for good would remove, for the person about to confirm it. */
    getSpacePurgeImpact(kind: 'PROJECT' | 'CHANNEL', id: string): Promise<SpacePurgeImpact> {
      return request(`/v1/${kind === 'PROJECT' ? 'projects' : 'channels'}/${id}/purge-impact`) as Promise<SpacePurgeImpact>
    },
    /** Deletes a Project or channel in the trash for good. Web only: a stale sign-in answers 403 `reauth_required`. */
    purgeSpace(kind: 'PROJECT' | 'CHANNEL', id: string, body: SpacePurgeRequest, idempotencyKey?: string): Promise<SpacePurgeResult> {
      return request(`/v1/${kind === 'PROJECT' ? 'projects' : 'channels'}/${id}/purge`, { method: 'POST', body, idempotencyKey }) as Promise<SpacePurgeResult>
    },
    /** The Workspace's automatic clean-up of the Project and channel trash (off until an owner or admin turns it on). */
    getTrashSettings(workspaceId: string): Promise<TrashSettings> {
      return request(`/v1/workspaces/${workspaceId}/trash-settings`) as Promise<TrashSettings>
    },
    setTrashSettings(workspaceId: string, body: TrashSettingsUpdate): Promise<TrashSettings> {
      return request(`/v1/workspaces/${workspaceId}/trash-settings`, { method: 'PUT', body }) as Promise<TrashSettings>
    },
    /** Who to ask about a Project the person cannot enter (the Workspace's owners and admins). */
    getProjectJoinGuide(projectId: string): Promise<ProjectJoinGuide> {
      return request(`/v1/projects/${projectId}/join-guide`) as Promise<ProjectJoinGuide>
    },
    getSpace(workspaceId: string): Promise<Space> {
      return request(`/v1/workspaces/${workspaceId}/space`).then(normalizeSpace)
    },
    /** The unread counts (and DM previews) of these conversations as the Space gives them now (PFI-222). */
    getConversationCounts(workspaceId: string, conversationIds: string[]): Promise<ConversationCounts> {
      return request(`/v1/workspaces/${workspaceId}/conversation-counts`, { method: 'POST', body: { conversationIds }, reads: true }) as Promise<ConversationCounts>
    },
}
