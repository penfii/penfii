import type { DraftItem, DraftPayload, FavoriteFolder, FavoriteItem, InboxFilter, InboxView, PushPublicKey, PushSubscriptionInfo, InboxPage, LaterKind, NotificationPreferences, ProjectPermissions, ReminderInfo, SearchResponse, SearchTab, Subscription, WatchTargetKind, StoredDraft, LaterItem, LaterState, ProjectPins, SavedKind } from '@penfii/contracts'
import { subscriptionPath, request } from '../transport'

export const personalApi = {
    getDrafts(workspaceId: string): Promise<DraftItem[]> {
      return request(`/v1/workspaces/${workspaceId}/drafts`) as Promise<DraftItem[]>
    },
    /** M53: the caller's own unsent text of a box whose conversation they may no longer open; null when there is none. */
    getKeptDraftText(contextKind: string, contextId: string): Promise<string | null> {
      return request('/v1/drafts/kept', { query: { contextKind, contextId } }).then((body) => (body as { text?: string } | null)?.text ?? null)
    },
    getDraft(contextKind: string, contextId: string): Promise<StoredDraft | null> {
      return request('/v1/drafts', { query: { contextKind, contextId } }).then((body) => (body ?? null) as StoredDraft | null)
    },
    /** `generation` names the input session (see `PutDraftRequest`). A save of a session that is over or older than the stored one is refused with `draft_closed`. */
    saveDraft(body: { contextKind: string; contextId: string; generation: string; expectedVersion?: number; payload: DraftPayload }): Promise<StoredDraft> {
      return request('/v1/drafts', { method: 'PUT', body, quiet: true }) as Promise<StoredDraft>
    },
    /** Ends an input session (the message was sent or the box was emptied), whether or not a save of it has arrived. */
    closeDraft(contextKind: string, contextId: string, generation: string): Promise<void> {
      // Sent as the message goes out, so a reload or a closed tab right after must not lose it: the draft would come back.
      return request('/v1/drafts', { method: 'DELETE', query: { contextKind, contextId, generation }, keepalive: true, quiet: true }).then(() => undefined)
    },
    deleteDraft(draftId: string): Promise<void> {
      return request(`/v1/drafts/${draftId}`, { method: 'DELETE' }).then(() => undefined)
    },
    getFavorites(workspaceId: string): Promise<FavoriteItem[]> {
      return request(`/v1/workspaces/${workspaceId}/favorites`) as Promise<FavoriteItem[]>
    },
    addFavorite(workspaceId: string, kind: SavedKind, targetId: string): Promise<FavoriteItem> {
      return request(`/v1/workspaces/${workspaceId}/favorites`, { method: 'PUT', body: { kind, targetId } }) as Promise<FavoriteItem>
    },
    removeFavorite(workspaceId: string, kind: SavedKind, targetId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/favorites/${kind}/${targetId}`, { method: 'DELETE' }).then(() => undefined)
    },
    /** `LISTED` reorders only the given Favorites among the places they hold (one folder); the default sets them first. */
    orderFavorites(workspaceId: string, items: Array<{ kind: SavedKind; targetId: string }>, scope?: 'ALL' | 'LISTED'): Promise<FavoriteItem[]> {
      return request(`/v1/workspaces/${workspaceId}/favorites/order`, { method: 'PUT', body: scope ? { items, scope } : { items } }) as Promise<FavoriteItem[]>
    },
    getLater(workspaceId: string, state: LaterState = 'ACTIVE'): Promise<LaterItem[]> {
      return request(`/v1/workspaces/${workspaceId}/later`, { query: { state } }) as Promise<LaterItem[]>
    },
    addLater(workspaceId: string, targetId: string, note?: string | null, kind: LaterKind = 'TICKET'): Promise<LaterItem> {
      return request(`/v1/workspaces/${workspaceId}/later`, { method: 'POST', body: { kind, targetId, note: note ?? null } }) as Promise<LaterItem>
    },
    setReminder(laterId: string, body: { dueAt: string; timeZone: string }): Promise<ReminderInfo> {
      return request(`/v1/later/${laterId}/reminder`, { method: 'PUT', body }) as Promise<ReminderInfo>
    },
    cancelReminder(laterId: string): Promise<void> {
      return request(`/v1/later/${laterId}/reminder`, { method: 'DELETE' }).then(() => undefined)
    },
    getFavoriteFolders(workspaceId: string): Promise<FavoriteFolder[]> {
      return (request(`/v1/workspaces/${workspaceId}/favorite-folders`) as Promise<{ items: FavoriteFolder[] }>).then((r) => r.items)
    },
    createFavoriteFolder(workspaceId: string, name: string): Promise<FavoriteFolder> {
      return request(`/v1/workspaces/${workspaceId}/favorite-folders`, { method: 'POST', body: { name } }) as Promise<FavoriteFolder>
    },
    renameFavoriteFolder(folderId: string, name: string): Promise<FavoriteFolder> {
      return request(`/v1/favorite-folders/${folderId}`, { method: 'PATCH', body: { name } }) as Promise<FavoriteFolder>
    },
    deleteFavoriteFolder(folderId: string): Promise<{ movedToTopLevel: number }> {
      return request(`/v1/favorite-folders/${folderId}`, { method: 'DELETE' }) as Promise<{ movedToTopLevel: number }>
    },
    orderFavoriteFolders(workspaceId: string, ids: string[]): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/favorite-folders/order`, { method: 'PUT', body: { ids } }).then(() => undefined)
    },
    moveFavorite(workspaceId: string, kind: SavedKind, targetId: string, folderId: string | null): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/favorites/${kind}/${targetId}/folder`, { method: 'PUT', body: { folderId } }).then(() => undefined)
    },
    /** `filter` is one type or several (a union); none is every kind. `state` is the only read axis. */
    getInbox(
      workspaceId: string,
      query: { filter?: InboxFilter | InboxFilter[]; state?: 'all' | 'unread'; view?: InboxView; includeSnoozed?: boolean; cursor?: string; limit?: number },
    ): Promise<InboxPage> {
      const { filter, includeSnoozed, ...rest } = query
      const joined = Array.isArray(filter) ? filter.join(',') : filter
      return request(`/v1/workspaces/${workspaceId}/inbox`, { query: { ...rest, filter: joined || undefined, includeSnoozed: includeSnoozed ? 'true' : undefined } }) as Promise<InboxPage>
    },
    inboxCommand(itemId: string, command: 'read' | 'unread' | 'archive' | 'unarchive' | 'snooze', body: { expectedVersion: number; until?: string }): Promise<{ id: string; state: string; snoozedUntil: string | null; archivedAt: string | null; version: number }> {
      return request(`/v1/inbox/${itemId}/commands/${command}`, { method: 'POST', body }) as Promise<{ id: string; state: string; snoozedUntil: string | null; archivedAt: string | null; version: number }>
    },
    inboxReadAll(workspaceId: string, filter?: InboxFilter | InboxFilter[]): Promise<{ changed: number }> {
      const joined = Array.isArray(filter) ? filter.join(',') : filter
      return request(`/v1/workspaces/${workspaceId}/inbox/commands/read-all`, { method: 'POST', body: joined ? { filter: joined } : {} }) as Promise<{ changed: number }>
    },
    getPushPublicKey(): Promise<PushPublicKey> {
      return request('/v1/push/vapid-public-key') as Promise<PushPublicKey>
    },
    listPushSubscriptions(): Promise<PushSubscriptionInfo[]> {
      return (request('/v1/me/push-subscriptions') as Promise<{ items: PushSubscriptionInfo[] }>).then((r) => r.items)
    },
    /** `subscription` is `PushSubscription.toJSON()`. The same endpoint again updates the row. */
    subscribePush(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, device: { userAgent?: string; label?: string } = {}): Promise<PushSubscriptionInfo> {
      return request('/v1/me/push-subscriptions', { method: 'POST', body: { ...subscription, ...device } }) as Promise<PushSubscriptionInfo>
    },
    unsubscribePush(id: string): Promise<void> {
      return request(`/v1/me/push-subscriptions/${id}`, { method: 'DELETE' }).then(() => undefined)
    },
    getSubscription(kind: WatchTargetKind, targetId: string): Promise<Subscription> {
      return request(`${subscriptionPath(kind, targetId)}`) as Promise<Subscription>
    },
    watch(kind: WatchTargetKind, targetId: string): Promise<Subscription> {
      return request(subscriptionPath(kind, targetId), { method: 'PUT' }) as Promise<Subscription>
    },
    unwatch(kind: WatchTargetKind, targetId: string): Promise<Subscription> {
      return request(subscriptionPath(kind, targetId), { method: 'DELETE' }) as Promise<Subscription>
    },
    getSubscriptions(workspaceId: string, kind?: WatchTargetKind): Promise<{ items: Subscription[] }> {
      return request(`/v1/workspaces/${workspaceId}/subscriptions`, { query: { kind } }) as Promise<{ items: Subscription[] }>
    },
    getNotificationPreferences(): Promise<NotificationPreferences> {
      return request('/v1/me/notification-preferences') as Promise<NotificationPreferences>
    },
    saveNotificationPreferences(body: Pick<NotificationPreferences, 'level' | 'dnd' | 'external'> & { expectedVersion: number }): Promise<NotificationPreferences> {
      return request('/v1/me/notification-preferences', { method: 'PUT', body }) as Promise<NotificationPreferences>
    },
    getMutedChannels(): Promise<{ channelIds: string[] }> {
      return request('/v1/me/muted-channels') as Promise<{ channelIds: string[] }>
    },
    muteChannel(channelId: string, muted: boolean): Promise<void> {
      return request(`/v1/channels/${channelId}/mute`, { method: muted ? 'PUT' : 'DELETE' }).then(() => undefined)
    },
    getProjectPermissions(projectId: string): Promise<ProjectPermissions> {
      return request(`/v1/projects/${projectId}/permissions`) as Promise<ProjectPermissions>
    },
    setDesignation(projectId: string, userId: string, body: { canWaiveDependencies: boolean; canManagePins: boolean }): Promise<unknown> {
      return request(`/v1/projects/${projectId}/members/${userId}/designation`, { method: 'PUT', body })
    },
    search(
      workspaceId: string,
      query: { q: string; kind: SearchTab; stateIds?: string; cursor?: string; limit?: number; tz?: string; includeArchived?: boolean },
    ): Promise<SearchResponse> {
      return request(`/v1/workspaces/${workspaceId}/search`, { query }) as Promise<SearchResponse>
    },
    updateLater(laterId: string, body: { expectedVersion: number; state?: LaterState; note?: string | null }): Promise<LaterItem> {
      return request(`/v1/later/${laterId}`, { method: 'PATCH', body }) as Promise<LaterItem>
    },
    removeLater(laterId: string): Promise<void> {
      return request(`/v1/later/${laterId}`, { method: 'DELETE' }).then(() => undefined)
    },
    getProjectPins(projectId: string): Promise<ProjectPins> {
      return request(`/v1/projects/${projectId}/pins`) as Promise<ProjectPins>
    },
    addProjectPin(projectId: string, body: { ticketId?: string; docId?: string; url?: string; title?: string | null }): Promise<ProjectPins> {
      return request(`/v1/projects/${projectId}/pins`, { method: 'POST', body }) as Promise<ProjectPins>
    },
    removePin(pinId: string): Promise<void> {
      return request(`/v1/pins/${pinId}`, { method: 'DELETE' }).then(() => undefined)
    },
}
