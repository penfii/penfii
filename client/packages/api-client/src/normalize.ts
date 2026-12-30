import type { Channel, Conversation, ConversationChange, Dm, DirectoryHit, DirectoryMessageHit, DirectoryOrganization, DirectoryPerson, DirectorySearch, FileObject, InvitationCreated, InvitationLinkProblem, Me, Message, WorkspacePerson, MessageHistory, OrganizationDirectory, Project, ReadResult, ServerInfo, Space, Team, Department, ThreadPage, Workspace } from '@penfii/contracts'
import type { AuthProvider, LongSessionPolicy, AuthOptions } from './types'
import { ApiError, isRecord, request } from './transport'

function limitNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

export function normalizeServerInfo(payload: unknown): ServerInfo {
  if (!isRecord(payload)) throw new ApiError(500, 'invalid_response', 'Expected server info')
  const limits = isRecord(payload.limits) ? payload.limits : {}
  return {
    apiVersion: typeof payload.apiVersion === 'string' ? payload.apiVersion : '',
    features: payload.features,
    ...(typeof payload.mcpUrl === 'string' ? { mcpUrl: payload.mcpUrl } : {}),
    limits: {
      messageBodyMaxBytes: limitNumber(limits.messageBodyMaxBytes),
      fileMaxBytes: limitNumber(limits.fileMaxBytes),
      sessionTtlSeconds: limitNumber(limits.sessionTtlSeconds),
    },
  }
}

export function normalizeMe(payload: unknown): Me {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a profile')
  }
  const email = typeof payload.email === 'string' ? payload.email : ''
  const displayName =
    typeof payload.displayName === 'string' && payload.displayName.length > 0
      ? payload.displayName
      : email || payload.id
  return {
    id: payload.id,
    email,
    displayName,
    locale: typeof payload.locale === 'string' ? payload.locale : null,
    timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : null,
    jobTitle: typeof payload.jobTitle === 'string' ? payload.jobTitle : null,
    statusEmoji: typeof payload.statusEmoji === 'string' ? payload.statusEmoji : null,
    statusText: typeof payload.statusText === 'string' ? payload.statusText : null,
    statusClearAt: typeof payload.statusClearAt === 'string' ? payload.statusClearAt : null,
    hasAvatar: payload.hasAvatar === true,
    ...(typeof payload.avatarRevision === 'number' ? { avatarRevision: payload.avatarRevision } : {}),
    emailVerifiedAt: typeof payload.emailVerifiedAt === 'string' ? payload.emailVerifiedAt : null,
    ...(typeof payload.accessVersion === 'string' ? { accessVersion: payload.accessVersion } : {}),
    ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
    ...(typeof payload.notificationLocale === 'string' ? { notificationLocale: payload.notificationLocale } : {}),
  }
}

export function normalizeWorkspacePerson(payload: unknown): WorkspacePerson {
  if (!isRecord(payload) || typeof payload.userId !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a person')
  }
  const teams = Array.isArray(payload.teams)
    ? payload.teams.flatMap((item) => {
        if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') return []
        return [{ id: item.id, name: item.name }]
      })
    : []
  return {
    userId: payload.userId,
    displayName: typeof payload.displayName === 'string' ? payload.displayName : payload.userId,
    email: typeof payload.email === 'string' ? payload.email : '',
    role: typeof payload.role === 'string' ? payload.role : 'MEMBER',
    state: typeof payload.state === 'string' ? payload.state : 'ACTIVE',
    jobTitle: typeof payload.jobTitle === 'string' ? payload.jobTitle : null,
    timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : null,
    statusEmoji: typeof payload.statusEmoji === 'string' ? payload.statusEmoji : null,
    statusText: typeof payload.statusText === 'string' ? payload.statusText : null,
    statusClearAt: typeof payload.statusClearAt === 'string' ? payload.statusClearAt : null,
    hasAvatar: payload.hasAvatar === true,
    ...(typeof payload.avatarRevision === 'number' ? { avatarRevision: payload.avatarRevision } : {}),
    teams,
  }
}

export function normalizeWorkspace(payload: unknown): Workspace {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a workspace')
  }
  return {
    id: payload.id,
    name: typeof payload.name === 'string' ? payload.name : payload.id,
    timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : 'UTC',
    ...(typeof payload.role === 'string' ? { role: payload.role } : {}),
  }
}

export function itemsOf<T>(payload: unknown): T[] {
  if (!isRecord(payload) || !Array.isArray(payload.items)) throw new ApiError(500, 'invalid_response', 'Expected a list')
  return payload.items as T[]
}

export function normalizeList<T>(payload: unknown, keys: string[], map: (value: unknown) => T): T[] {
  let source: unknown = payload
  if (isRecord(payload)) {
    for (const key of keys) {
      if (Array.isArray(payload[key])) {
        source = payload[key]
        break
      }
    }
  }
  if (!Array.isArray(source)) throw new ApiError(500, 'invalid_response', 'Expected a list')
  return source.map((item) => map(item))
}

export function normalizeChannel(payload: unknown): Channel {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a channel')
  }
  const visibility = payload.visibility === 'PRIVATE' ? 'PRIVATE' : 'PUBLIC'
  const channel: Channel = {
    id: payload.id,
    name: typeof payload.name === 'string' ? payload.name : payload.id,
    visibility,
    teamId: typeof payload.teamId === 'string' ? payload.teamId : null,
    projectId: typeof payload.projectId === 'string' ? payload.projectId : null,
    conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : payload.id,
    unreadCount: typeof payload.unreadCount === 'number' ? payload.unreadCount : 0,
    description: typeof payload.description === 'string' ? payload.description : null,
    role: typeof payload.role === 'string' ? payload.role : null,
    archivedAt: typeof payload.archivedAt === 'string' ? payload.archivedAt : null,
    archivedBy: typeof payload.archivedBy === 'string' ? payload.archivedBy : null,
  }
  if (typeof payload.allowMemberInvites === 'boolean') channel.allowMemberInvites = payload.allowMemberInvites
  if (typeof payload.joined === 'boolean') channel.joined = payload.joined
  else if ('role' in payload) channel.joined = typeof payload.role === 'string'
  return channel
}

export function normalizeTeam(payload: unknown): Team {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a team')
  }
  return {
    id: payload.id,
    name: typeof payload.name === 'string' ? payload.name : payload.id,
    description: typeof payload.description === 'string' ? payload.description : null,
    archivedAt: typeof payload.archivedAt === 'string' ? payload.archivedAt : null,
    departmentId: typeof payload.departmentId === 'string' ? payload.departmentId : null,
  }
}

export function normalizeDepartment(payload: unknown): Department {
  if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.name !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a department')
  }
  return {
    id: payload.id,
    workspaceId: typeof payload.workspaceId === 'string' ? payload.workspaceId : '',
    parentId: typeof payload.parentId === 'string' ? payload.parentId : null,
    name: payload.name,
    position: typeof payload.position === 'number' ? payload.position : 0,
  }
}

/** Whom to ask about a Project the person is not in; anything but the documented shape is left out, and the screen then shows nobody. */
function joinContactsOf(value: unknown): Project['joinContacts'] {
  if (!isRecord(value) || value.contactScope !== 'PROJECT_ADMINS' || !Array.isArray(value.contacts)) return undefined
  const contacts: NonNullable<Project['joinContacts']>['contacts'] = []
  for (const item of value.contacts) {
    if (!isRecord(item) || typeof item.userId !== 'string' || typeof item.displayName !== 'string' || typeof item.hasAvatar !== 'boolean') return undefined
    contacts.push({ userId: item.userId, displayName: item.displayName, hasAvatar: item.hasAvatar, ...(typeof item.avatarRevision === 'number' ? { avatarRevision: item.avatarRevision } : {}) })
  }
  return { contactScope: value.contactScope, contacts }
}

export function normalizeProject(payload: unknown): Project {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a project')
  }
  const teamIds = Array.isArray(payload.teamIds)
    ? payload.teamIds.filter((id): id is string => typeof id === 'string')
    : []
  return {
    id: payload.id,
    name: typeof payload.name === 'string' ? payload.name : payload.id,
    ticketPrefix: typeof payload.ticketPrefix === 'string' ? payload.ticketPrefix : undefined,
    teamIds,
    // Older servers do not say: the Project then opens as it always did.
    participating: typeof payload.participating === 'boolean' ? payload.participating : undefined,
    canManage: typeof payload.canManage === 'boolean' ? payload.canManage : undefined,
    canEdit: typeof payload.canEdit === 'boolean' ? payload.canEdit : undefined,
    archivedAt: typeof payload.archivedAt === 'string' ? payload.archivedAt : null,
    archivedBy: typeof payload.archivedBy === 'string' ? payload.archivedBy : null,
    joinContacts: joinContactsOf(payload.joinContacts),
  }
}

export function normalizeDm(payload: unknown): Dm {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a direct message')
  }
  const listed = Array.isArray(payload.memberIds)
    ? payload.memberIds
    : Array.isArray(payload.userIds)
      ? payload.userIds
      : []
  const memberIds = listed.filter((id): id is string => typeof id === 'string')
  const peers = Array.isArray(payload.peers)
    ? payload.peers.flatMap((item) => {
        if (!isRecord(item) || typeof item.id !== 'string') return []
        return [{
          id: item.id,
          displayName: typeof item.displayName === 'string' ? item.displayName : item.id,
          username: typeof item.username === 'string' ? item.username : null,
        }]
      })
    : []
  return {
    id: payload.id,
    memberIds,
    conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : payload.id,
    peers,
    lastMessagePreview: typeof payload.lastMessagePreview === 'string' ? payload.lastMessagePreview : null,
    lastMessageAt: typeof payload.lastMessageAt === 'string' ? payload.lastMessageAt : null,
    lastMessageSeq: typeof payload.lastMessageSeq === 'number' ? payload.lastMessageSeq : null,
    unreadCount: typeof payload.unreadCount === 'number' ? payload.unreadCount : 0,
  }
}

export function normalizeSpace(payload: unknown): Space {
  if (!isRecord(payload)) throw new ApiError(500, 'invalid_response', 'Expected a space')
  return {
    teams: Array.isArray(payload.teams) ? payload.teams.map((item) => normalizeTeam(item)) : [],
    projects: Array.isArray(payload.projects) ? payload.projects.map((item) => normalizeProject(item)) : [],
    channels: Array.isArray(payload.channels) ? payload.channels.map((item) => normalizeChannel(item)) : [],
    dms: Array.isArray(payload.dms) ? payload.dms.map((item) => normalizeDm(item)) : [],
  }
}

export function normalizeMessage(payload: unknown): Message {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a message')
  }
  const reactions = Array.isArray(payload.reactions)
    ? payload.reactions.flatMap((item) => {
        if (!isRecord(item) || typeof item.emoji !== 'string') return []
        const userIds = Array.isArray(item.userIds)
          ? item.userIds.filter((id): id is string => typeof id === 'string')
          : []
        return [{
          emoji: item.emoji,
          count: typeof item.count === 'number' ? item.count : userIds.length,
          reactedByMe: item.reactedByMe === true,
          userIds,
        }]
      })
    : []
  return {
    id: payload.id,
    streamSeq: typeof payload.streamSeq === 'number' ? payload.streamSeq : 0,
    authorId: typeof payload.authorId === 'string' ? payload.authorId : '',
    authorDisplayName: typeof payload.authorDisplayName === 'string' ? payload.authorDisplayName : '',
    authorKind: payload.authorKind === 'INTEGRATION' ? 'INTEGRATION' : 'HUMAN',
    version: typeof payload.version === 'number' ? payload.version : 0,
    deleted: payload.deleted === true,
    bodyMd: payload.deleted === true || typeof payload.bodyMd !== 'string' ? null : payload.bodyMd,
    createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : '',
    editedAt: typeof payload.editedAt === 'string' ? payload.editedAt : null,
    replyCount: typeof payload.replyCount === 'number' ? payload.replyCount : 0,
    lastReplyAt: typeof payload.lastReplyAt === 'string' ? payload.lastReplyAt : null,
    replyToId: typeof payload.replyToId === 'string' ? payload.replyToId : null,
    threadRootId: typeof payload.threadRootId === 'string' ? payload.threadRootId : null,
    reactions,
    attachments: normalizeAttachments(payload.attachments),
  }
}

export function normalizeFile(payload: unknown): FileObject {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a file')
  }
  return {
    id: payload.id,
    generation: typeof payload.generation === 'number' ? payload.generation : 0,
    filename: typeof payload.filename === 'string' ? payload.filename : '',
    byteSize: typeof payload.byteSize === 'number' ? payload.byteSize : 0,
    mime: typeof payload.mime === 'string' ? payload.mime : null,
    state: typeof payload.state === 'string' ? payload.state : '',
  }
}

function normalizeAttachments(value: unknown): Message['attachments'] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.fileId !== 'string') return []
    return [{
      id: item.id,
      fileId: item.fileId,
      filename: typeof item.filename === 'string' ? item.filename : '',
      byteSize: typeof item.byteSize === 'number' ? item.byteSize : 0,
      mime: typeof item.mime === 'string' ? item.mime : null,
      state: typeof item.state === 'string' ? item.state : '',
    }]
  })
}

export function normalizeMessages(payload: unknown): Message[] {
  return normalizeList(payload, ['messages', 'items'], normalizeMessage)
}

export function normalizeThread(payload: unknown): ThreadPage {
  if (Array.isArray(payload)) return { generation: null, messages: payload.map((item) => normalizeMessage(item)) }
  if (!isRecord(payload)) throw new ApiError(500, 'invalid_response', 'Expected a thread')
  const messages = Array.isArray(payload.messages) ? payload.messages.map((item) => normalizeMessage(item)) : []
  return {
    generation: typeof payload.generation === 'number' ? payload.generation : null,
    messages,
  }
}

export function normalizeConversation(payload: unknown): Conversation {
  if (!isRecord(payload) || typeof payload.id !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a conversation')
  }
  const read = isRecord(payload.read) ? payload.read : payload
  if (typeof payload.lastChangeSeq !== 'number') {
    throw new ApiError(500, 'invalid_response', 'Expected a conversation cursor')
  }
  return {
    id: payload.id,
    generation: typeof read.generation === 'number' ? read.generation : null,
    readThroughSeq: typeof read.readThroughSeq === 'number' ? read.readThroughSeq : null,
    manualUnreadFromSeq: typeof read.manualUnreadFromSeq === 'number' ? read.manualUnreadFromSeq : null,
    title: typeof payload.title === 'string' ? payload.title : null,
    kind: typeof payload.kind === 'string' ? payload.kind : null,
    lastChangeSeq: payload.lastChangeSeq,
  }
}

export function normalizeHistory(payload: unknown): MessageHistory {
  const versions = normalizeList(payload, ['versions'], (item) => {
    if (!isRecord(item) || typeof item.version !== 'number') {
      throw new ApiError(500, 'invalid_response', 'Expected a message version')
    }
    return {
      version: item.version,
      bodyMd: typeof item.bodyMd === 'string' ? item.bodyMd : '',
      editedAt: typeof item.recordedAt === 'string' ? item.recordedAt : null,
    }
  })
  return { versions }
}

export function normalizeRead(payload: unknown, sentSeq: number): ReadResult {
  if (!isRecord(payload) || typeof payload.generation !== 'number') {
    throw new ApiError(500, 'invalid_response', 'Expected a read result')
  }
  return {
    generation: payload.generation,
    readThroughSeq: typeof payload.readThroughSeq === 'number' ? payload.readThroughSeq : sentSeq,
    manualUnreadFromSeq: typeof payload.manualUnreadFromSeq === 'number' ? payload.manualUnreadFromSeq : null,
  }
}

export function normalizeChanges(payload: unknown): ConversationChange[] {
  return normalizeList(payload, ['changes', 'items'], (item) => {
    if (!isRecord(item) || typeof item.changeSeq !== 'number' || typeof item.messageId !== 'string') {
      throw new ApiError(500, 'invalid_response', 'Expected a change')
    }
    return {
      conversationId: typeof item.conversationId === 'string' ? item.conversationId : '',
      changeSeq: item.changeSeq,
      messageId: item.messageId,
      messageVersion: typeof item.messageVersion === 'number' ? item.messageVersion : 0,
      changeKind: typeof item.changeKind === 'string' ? item.changeKind : '',
    }
  })
}

/** Every reason the server gives for an invitation answer without a link (the `linkProblem` enum); a missing entry is a type error. */
const LINK_PROBLEMS: Record<InvitationLinkProblem, true> = {
  public_url_not_set: true,
  public_url_invalid: true,
  public_url_loopback: true,
  public_url_insecure_http: true,
  link_not_recoverable: true,
}

function isLinkProblem(value: unknown): value is InvitationLinkProblem {
  return typeof value === 'string' && Object.hasOwn(LINK_PROBLEMS, value)
}

export function normalizeInvitation(payload: unknown): InvitationCreated {
  if (
    !isRecord(payload) ||
    typeof payload.id !== 'string' ||
    typeof payload.email !== 'string' ||
    typeof payload.role !== 'string' ||
    typeof payload.expiresAt !== 'string'
  ) {
    throw new ApiError(500, 'invalid_response', 'Expected an invitation')
  }
  const status = payload.emailStatus
  const problem = payload.linkProblem
  return {
    id: payload.id,
    email: payload.email,
    role: payload.role,
    expiresAt: payload.expiresAt,
    ...(typeof payload.inviteLink === 'string' ? { inviteLink: payload.inviteLink } : {}),
    ...(isLinkProblem(problem) ? { linkProblem: problem } : {}),
    reissued: payload.reissued === true,
    emailStatus: status === 'SENT' || status === 'FAILED' || status === 'PENDING' ? status : 'NOT_CONFIGURED',
    ...(typeof payload.emailError === 'string' ? { emailError: payload.emailError } : {}),
  }
}

function normalizePerson(payload: unknown): DirectoryPerson {
  if (
    !isRecord(payload) ||
    typeof payload.id !== 'string' ||
    typeof payload.displayName !== 'string' ||
    typeof payload.email !== 'string'
  ) {
    throw new ApiError(500, 'invalid_response', 'Expected a person')
  }
  return {
    id: payload.id,
    displayName: payload.displayName,
    username: typeof payload.username === 'string' ? payload.username : null,
    email: payload.email,
    organizationId: typeof payload.organizationId === 'string' ? payload.organizationId : '',
    organizationName: typeof payload.organizationName === 'string' ? payload.organizationName : '',
    affiliation: Array.isArray(payload.affiliation)
      ? payload.affiliation.filter((item): item is string => typeof item === 'string')
      : [],
  }
}

function normalizeOrganization(payload: unknown): DirectoryOrganization {
  if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.name !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected an organization')
  }
  return {
    id: payload.id,
    name: payload.name,
    timeZone: typeof payload.timeZone === 'string' ? payload.timeZone : '',
    memberCount: typeof payload.memberCount === 'number' ? payload.memberCount : 0,
  }
}

function normalizeMessageHit(payload: unknown): DirectoryMessageHit {
  if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.conversationId !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a message')
  }
  return {
    id: payload.id,
    conversationId: payload.conversationId,
    authorId: typeof payload.authorId === 'string' ? payload.authorId : '',
    authorName: typeof payload.authorName === 'string' ? payload.authorName : '',
    snippet: typeof payload.snippet === 'string' ? payload.snippet : '',
    createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : '',
  }
}

function normalizeHit(payload: unknown): DirectoryHit {
  if (!isRecord(payload) || typeof payload.id !== 'string' || typeof payload.title !== 'string') {
    throw new ApiError(500, 'invalid_response', 'Expected a search hit')
  }
  const type = payload.type
  if (type !== 'person' && type !== 'organization' && type !== 'message') {
    throw new ApiError(500, 'invalid_response', 'Expected a search hit')
  }
  return {
    type,
    id: payload.id,
    title: payload.title,
    subtitle: typeof payload.subtitle === 'string' ? payload.subtitle : '',
    person: payload.person ? normalizePerson(payload.person) : undefined,
    organization: payload.organization ? normalizeOrganization(payload.organization) : undefined,
    message: payload.message ? normalizeMessageHit(payload.message) : undefined,
  }
}

export function normalizeDirectorySearch(payload: unknown): DirectorySearch {
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new ApiError(500, 'invalid_response', 'Expected search results')
  }
  return {
    query: typeof payload.query === 'string' ? payload.query : '',
    results: payload.results.map((item) => normalizeHit(item)),
  }
}

export function normalizeOrganizationDirectory(payload: unknown): OrganizationDirectory {
  if (!isRecord(payload) || !Array.isArray(payload.members)) {
    throw new ApiError(500, 'invalid_response', 'Expected an organization')
  }
  return {
    organization: normalizeOrganization(payload.organization),
    members: payload.members.map((item) => normalizePerson(item)),
  }
}

export function recoveryCodes(payload: unknown): string[] {
  if (!isRecord(payload) || !Array.isArray(payload.recoveryCodes) || !payload.recoveryCodes.every((code) => typeof code === 'string')) {
    throw new ApiError(500, 'invalid_response', 'Expected recovery codes')
  }
  return payload.recoveryCodes as string[]
}

export function fetchAuthOptions(): Promise<AuthOptions> {
  return request('/v1/auth/providers').then((payload) => {
    const providers = isRecord(payload) && Array.isArray(payload.items) ? (payload.items as AuthProvider[]) : []
    const long = isRecord(payload) && isRecord(payload.longSession) ? payload.longSession : null
    const longSession: LongSessionPolicy = {
      enabled: long?.enabled === true,
      maxAgeSeconds: typeof long?.maxAgeSeconds === 'number' ? long.maxAgeSeconds : 0,
      idleSeconds: typeof long?.idleSeconds === 'number' ? long.idleSeconds : 0,
    }
    return { providers, longSession }
  })
}
