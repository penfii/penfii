import type { ManagedChannel, Channel, ChannelMember, CreateWebhookRequest, Webhook, WebhookCreated, WebhookList, Conversation, ConversationChange, Dm, DirectorySearch, EditMessageRequest, FileObject, ManualUnreadRequest, Message, MessageHistory, MessageLocation, ReferenceCandidates, OrganizationDirectory, ReactionRequest, ReadRequest, ReadResult, SendMessageRequest, ThreadPage } from '@penfii/contracts'
import { isApiError, request } from '../transport'
import { itemsOf, normalizeChannel, normalizeDm, normalizeMessage, normalizeFile, normalizeMessages, normalizeThread, normalizeConversation, normalizeHistory, normalizeRead, normalizeChanges, normalizeDirectorySearch, normalizeOrganizationDirectory } from '../normalize'

export const conversationsApi = {
    createChannel(
      workspaceId: string,
      body: {
        name: string
        visibility: 'PUBLIC' | 'PRIVATE'
        description?: string | null
        teamId?: string | null
        projectId?: string | null
      },
      /** Names are not unique: the key, not the name, keeps a retry from creating a second channel. */
      idempotencyKey?: string,
    ): Promise<Channel> {
      return request(`/v1/workspaces/${workspaceId}/channels`, { method: 'POST', body, idempotencyKey }).then(normalizeChannel)
    },
    joinChannel(channelId: string): Promise<void> {
      return request(`/v1/channels/${channelId}/join`, { method: 'POST', body: {} }).then(() => undefined)
    },
    getChannelMembers(channelId: string): Promise<ChannelMember[]> {
      return request(`/v1/channels/${channelId}/members`).then((payload) => itemsOf<ChannelMember>(payload))
    },
    addChannelMember(channelId: string, userId: string): Promise<ChannelMember> {
      return request(`/v1/channels/${channelId}/members/${userId}`, { method: 'PUT', body: {} }) as Promise<ChannelMember>
    },
    /** Makes a member of a private channel its manager or a plain member. */
    setChannelMemberRole(channelId: string, userId: string, role: 'MANAGER' | 'MEMBER'): Promise<ChannelMember> {
      return request(`/v1/channels/${channelId}/members/${userId}`, { method: 'PATCH', body: { role } }) as Promise<ChannelMember>
    },
    /** The caller leaves a private channel. */
    leaveChannel(channelId: string, userId: string): Promise<void> {
      return request(`/v1/channels/${channelId}/members/${userId}`, { method: 'DELETE' }) as Promise<void>
    },
    /** A manager or the Project's admin takes another person out of a private channel (the last manager stays). */
    removeChannelMember(channelId: string, userId: string): Promise<void> {
      return request(`/v1/channels/${channelId}/members/${userId}`, { method: 'DELETE' }) as Promise<void>
    },
    /** The private channels of a Project for its admin, whether or not they can read them. */
    listProjectPrivateChannels(projectId: string): Promise<ManagedChannel[]> {
      return request(`/v1/projects/${projectId}/private-channels`).then((payload) => itemsOf<ManagedChannel>(payload))
    },
    updateChannel(
      channelId: string,
      body: { name?: string; visibility?: 'PUBLIC' | 'PRIVATE'; description?: string | null; allowMemberInvites?: boolean; expected?: { name?: string; description?: string | null } },
    ): Promise<Channel> {
      return request(`/v1/channels/${channelId}`, { method: 'PATCH', body }).then(normalizeChannel)
    },
    listChannelWebhooks(channelId: string): Promise<WebhookList> {
      return request(`/v1/channels/${channelId}/webhooks`) as Promise<WebhookList>
    },
    createChannelWebhook(channelId: string, body: CreateWebhookRequest): Promise<WebhookCreated> {
      return request(`/v1/channels/${channelId}/webhooks`, { method: 'POST', body }) as Promise<WebhookCreated>
    },
    rotateWebhook(webhookId: string): Promise<WebhookCreated> {
      return request(`/v1/webhooks/${webhookId}/rotate`, { method: 'POST', body: {} }) as Promise<WebhookCreated>
    },
    revokeWebhook(webhookId: string): Promise<Webhook> {
      return request(`/v1/webhooks/${webhookId}/revoke`, { method: 'POST', body: {} }) as Promise<Webhook>
    },
    createDm(workspaceId: string, body: { userIds: string[] }): Promise<Dm> {
      return request(`/v1/workspaces/${workspaceId}/dms`, { method: 'POST', body }).then(normalizeDm)
    },
    getConversation(conversationId: string): Promise<Conversation> {
      return request(`/v1/conversations/${conversationId}`).then(normalizeConversation)
    },
    /** Root messages, newest first. `beforeSeq` reads older; `afterSeq` reads the page right after it (newer). */
    listMessages(conversationId: string, query: { beforeSeq?: number; afterSeq?: number; limit: number }): Promise<Message[]> {
      return request(`/v1/conversations/${conversationId}/messages`, { query }).then(normalizeMessages)
    },
    referenceCandidates(
      workspaceId: string,
      query: { q: string; kinds?: string; limit?: number },
      signal?: AbortSignal,
    ): Promise<ReferenceCandidates> {
      return request(`/v1/workspaces/${workspaceId}/references/candidates`, { query, signal }) as Promise<ReferenceCandidates>
    },
    locateMessage(conversationId: string, messageId: string): Promise<MessageLocation> {
      return request(`/v1/conversations/${conversationId}/messages/${messageId}/location`) as Promise<MessageLocation>
    },
    /** A thread, oldest first. `afterSeq` reads newer; `beforeSeq` reads the page right before it (older). */
    listThread(rootId: string, query: { afterSeq?: number; beforeSeq?: number; limit: number }): Promise<ThreadPage> {
      return request(`/v1/messages/${rootId}/thread`, { query }).then(normalizeThread)
    },
    createFile(workspaceId: string, body: { filename: string; byteSize: number }): Promise<FileObject> {
      return request(`/v1/workspaces/${workspaceId}/files`, { method: 'POST', body }).then(normalizeFile)
    },
    /** Whether the server no longer has this file (never attached and swept). False when it cannot be told. */
    fileGone(fileId: string): Promise<boolean> {
      return request(`/v1/files/${fileId}/content`, { method: 'HEAD', reads: true }).then(
        () => false,
        (error: unknown) => isApiError(error) && error.status === 404,
      )
    },
    deleteFile(fileId: string): Promise<void> {
      return request(`/v1/files/${fileId}`, { method: 'DELETE' }).then(() => undefined)
    },
    sendMessage(conversationId: string, body: SendMessageRequest, idempotencyKey: string): Promise<Message> {
      return request(`/v1/conversations/${conversationId}/messages`, {
        method: 'POST',
        body,
        idempotencyKey,
      }).then(normalizeMessage)
    },
    editMessage(messageId: string, body: EditMessageRequest, idempotencyKey: string): Promise<Message> {
      return request(`/v1/messages/${messageId}`, { method: 'PATCH', body, idempotencyKey }).then(normalizeMessage)
    },
    deleteMessage(messageId: string, idempotencyKey: string): Promise<void> {
      return request(`/v1/messages/${messageId}`, { method: 'DELETE', idempotencyKey }).then(() => undefined)
    },
    messageHistory(messageId: string): Promise<MessageHistory> {
      return request(`/v1/messages/${messageId}/history`).then(normalizeHistory)
    },
    putReaction(messageId: string, body: ReactionRequest, idempotencyKey: string): Promise<void> {
      return request(`/v1/messages/${messageId}/reactions`, { method: 'PUT', body, idempotencyKey }).then(
        () => undefined,
      )
    },
    deleteReaction(messageId: string, body: ReactionRequest, idempotencyKey: string): Promise<void> {
      return request(`/v1/messages/${messageId}/reactions`, { method: 'DELETE', body, idempotencyKey }).then(
        () => undefined,
      )
    },
    markConversationRead(conversationId: string, body: ReadRequest, idempotencyKey: string): Promise<ReadResult> {
      return request(`/v1/conversations/${conversationId}/read`, { method: 'POST', body, idempotencyKey, quiet: true }).then(
        (payload) => normalizeRead(payload, body.readThroughSeq),
      )
    },
    markConversationUnread(
      conversationId: string,
      body: ManualUnreadRequest,
      idempotencyKey: string,
    ): Promise<void> {
      return request(`/v1/conversations/${conversationId}/manual-unread`, {
        method: 'POST',
        body,
        idempotencyKey,
      }).then(() => undefined)
    },
    getThreadRead(rootId: string): Promise<ReadResult> {
      return request(`/v1/threads/${rootId}/read`).then((payload) => normalizeRead(payload, 0))
    },
    markThreadRead(rootId: string, body: ReadRequest, idempotencyKey: string): Promise<ReadResult> {
      return request(`/v1/threads/${rootId}/read`, { method: 'POST', body, idempotencyKey, quiet: true }).then((payload) =>
        normalizeRead(payload, body.readThroughSeq),
      )
    },
    markThreadUnread(rootId: string, body: ManualUnreadRequest, idempotencyKey: string): Promise<void> {
      return request(`/v1/threads/${rootId}/manual-unread`, { method: 'POST', body, idempotencyKey }).then(
        () => undefined,
      )
    },
    listChanges(conversationId: string, afterSeq: number): Promise<ConversationChange[]> {
      return request(`/v1/conversations/${conversationId}/changes`, { query: { afterSeq } }).then(normalizeChanges)
    },
    searchDirectory(
      workspaceId: string,
      query: { q?: string; types?: string; limit?: number },
    ): Promise<DirectorySearch> {
      return request(`/v1/workspaces/${workspaceId}/search`, { query }).then(normalizeDirectorySearch)
    },
    organizationDirectory(workspaceId: string, organizationId: string): Promise<OrganizationDirectory> {
      return request(`/v1/workspaces/${workspaceId}/organizations/${organizationId}`).then(normalizeOrganizationDirectory)
    },
}
