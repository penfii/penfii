import type { TicketReference, DocBackrefPage, DocAccessRole, DocComment, DocNode, DocPage, DocPurgePreview, DocRecord, DocRecordList, DocRestorePlaces, DocRestoreResult, DocTrashPage, DocParticipant, DocTemplate, DocTemplateDetail, DocVersion, DocVersionSummary, DocVisibility, ProjectPins, DocActivityItem, DocProjectConflict, DocActivityKind, DocFeedPage, RecentVisitKind, RecentVisitPage, RecentVisitRetention, RecentVisitSettings, DocHome, DocMovePlan, DocMovePreview, DocRecentItem, DocRecentKind, MarkdownConversion, ResolvedReference, ReferenceKind } from '@penfii/contracts'
import { request } from '../transport'

export const docsApi = {
    getDocTree(workspaceId: string, projectId?: string): Promise<DocNode[]> {
      return (request(`/v1/workspaces/${workspaceId}/docs/tree`, { query: { projectId } }) as Promise<{ nodes: DocNode[] }>).then((r) => r.nodes)
    },
    /** With `idempotencyKey`, sending the same request again (an answer that was lost) answers the page it made. */
    createDoc(
      workspaceId: string,
      body: { title: string; parentId?: string | null; projectId?: string | null; visibility: DocVisibility; scopeProjectId?: string | null; scopeTeamId?: string | null; participants?: Array<{ userId: string; role: DocAccessRole }>; templateId?: string; contentMd?: string },
      idempotencyKey?: string,
    ): Promise<DocPage> {
      return request(`/v1/workspaces/${workspaceId}/docs`, { method: 'POST', body, idempotencyKey }) as Promise<DocPage>
    },
    getDoc(docId: string): Promise<DocPage> {
      return request(`/v1/docs/${docId}`) as Promise<DocPage>
    },
    updateDoc(docId: string, body: { title?: string; projectId?: string | null; fullWidth?: boolean }): Promise<DocPage> {
      return request(`/v1/docs/${docId}`, { method: 'PATCH', body }) as Promise<DocPage>
    },
    saveDoc(docId: string, body: { expectedRevisionNo: number; title: string; contentMd: string }): Promise<DocPage> {
      return request(`/v1/docs/${docId}/content`, { method: 'PUT', body }) as Promise<DocPage>
    },
    createDocVersion(docId: string, expectedRevisionNo: number): Promise<DocVersionSummary> {
      return request(`/v1/docs/${docId}/versions`, { method: 'POST', body: { expectedRevisionNo } }) as Promise<DocVersionSummary>
    },
    getDocVersions(docId: string, before?: number): Promise<{ items: DocVersionSummary[]; nextBefore: number | null }> {
      return request(`/v1/docs/${docId}/versions`, { query: { before } }) as Promise<{ items: DocVersionSummary[]; nextBefore: number | null }>
    },
    getDocVersion(docId: string, versionNo: number): Promise<DocVersion> {
      return request(`/v1/docs/${docId}/versions/${versionNo}`) as Promise<DocVersion>
    },
    /** Restores a Version as a new revision of the page; the answer is the page and says which Version kept the page as it was. */
    restoreDocVersion(docId: string, versionNo: number, expectedRevisionNo: number): Promise<DocPage & { restoredVersionNo: number; keptVersionNo: number | null }> {
      return request(`/v1/docs/${docId}/versions/${versionNo}/restore`, { method: 'POST', body: { expectedRevisionNo } }) as Promise<DocPage & { restoredVersionNo: number; keptVersionNo: number | null }>
    },
    /** The automatic records of a page, newest first; only for who may edit it. */
    getDocRecords(docId: string, before?: string, limit?: number): Promise<DocRecordList> {
      return request(`/v1/docs/${docId}/records`, { query: { before, limit } }) as Promise<DocRecordList>
    },
    getDocRecord(docId: string, recordId: string): Promise<DocRecord> {
      return request(`/v1/docs/${docId}/records/${recordId}`) as Promise<DocRecord>
    },
    /** As `restoreDocVersion`, from an automatic record. */
    restoreDocRecord(docId: string, recordId: string, expectedRevisionNo: number): Promise<DocPage & { restoredRecordId: string; keptVersionNo: number | null }> {
      return request(`/v1/docs/${docId}/records/${recordId}/restore`, { method: 'POST', body: { expectedRevisionNo } }) as Promise<DocPage & { restoredRecordId: string; keptVersionNo: number | null }>
    },
    /** Deletes one record for good; only a manager of the page may. */
    deleteDocRecord(docId: string, recordId: string): Promise<void> {
      return request(`/v1/docs/${docId}/records/${recordId}`, { method: 'DELETE' }).then(() => undefined)
    },
    moveDoc(docId: string, body: { parentId: string | null; beforeId?: string | null; projectId?: string | null }): Promise<DocMovePlan | null> {
      return (request(`/v1/docs/${docId}/move`, { method: 'POST', body }) as Promise<{ plan?: DocMovePlan }>).then((r) => r?.plan ?? null)
    },
    /** The same move run and rolled back: its plan, or the rule that would stop it. Nothing changes. */
    previewMoveDoc(docId: string, body: { parentId: string | null; beforeId?: string | null; projectId?: string | null }): Promise<DocMovePreview> {
      return request(`/v1/docs/${docId}/move-preview`, { method: 'POST', body }) as Promise<DocMovePreview>
    },
    getDocProjectConflicts(workspaceId: string): Promise<DocProjectConflict[]> {
      return (request(`/v1/workspaces/${workspaceId}/docs/project-conflicts`) as Promise<{ items: DocProjectConflict[] }>).then((r) => r.items)
    },
    repairDocProjectConflict(docId: string, body: { parentId: string; action: 'ADOPT_PARENT_PROJECT' | 'DETACH' }): Promise<void> {
      return request(`/v1/docs/${docId}/project-conflict-repair`, { method: 'POST', body }).then(() => undefined)
    },
    getDocHome(workspaceId: string, projectId?: string): Promise<DocHome> {
      return request(`/v1/workspaces/${workspaceId}/docs/home`, { query: { projectId } }) as Promise<DocHome>
    },
    getDocRecent(workspaceId: string, query: { projectId?: string; kind?: DocRecentKind; cursor?: string; limit?: number } = {}): Promise<DocFeedPage<DocRecentItem>> {
      return request(`/v1/workspaces/${workspaceId}/docs/recent`, { query }) as Promise<DocFeedPage<DocRecentItem>>
    },
    getDocActivity(workspaceId: string, query: { projectId?: string; kind?: DocActivityKind; cursor?: string; limit?: number } = {}): Promise<DocFeedPage<DocActivityItem>> {
      return request(`/v1/workspaces/${workspaceId}/docs/activity`, { query }) as Promise<DocFeedPage<DocActivityItem>>
    },
    /** Notes that I opened the page (my own history; the page is not touched). */
    recordDocView(docId: string): Promise<void> {
      return request(`/v1/docs/${docId}/view`, { method: 'POST' }).then(() => undefined)
    },
    deleteDocView(docId: string): Promise<void> {
      return request(`/v1/docs/${docId}/view`, { method: 'DELETE' }).then(() => undefined)
    },
    clearDocViews(workspaceId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/doc-views`, { method: 'DELETE' }).then(() => undefined)
    },
    /** Notes that I opened a Ticket, Doc, conversation or Project (my own history; the target is not touched). */
    recordRecentVisit(kind: RecentVisitKind, targetId: string): Promise<void> {
      return request('/v1/recent-visits', { method: 'POST', body: { kind, targetId }, quiet: true }).then(() => undefined)
    },
    getRecentVisits(workspaceId: string, query: { kind?: RecentVisitKind; cursor?: string; limit?: number } = {}): Promise<RecentVisitPage> {
      return request(`/v1/workspaces/${workspaceId}/recent-visits`, { query }) as Promise<RecentVisitPage>
    },
    removeRecentVisit(workspaceId: string, kind: RecentVisitKind, targetId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/recent-visits/${kind}/${targetId}`, { method: 'DELETE' }).then(() => undefined)
    },
    clearRecentVisits(workspaceId: string): Promise<{ removed: number }> {
      return request(`/v1/workspaces/${workspaceId}/recent-visits`, { method: 'DELETE' }) as Promise<{ removed: number }>
    },
    getRecentVisitSettings(workspaceId: string): Promise<RecentVisitSettings> {
      return request(`/v1/workspaces/${workspaceId}/recent-visits/settings`) as Promise<RecentVisitSettings>
    },
    setRecentVisitSettings(workspaceId: string, body: { enabled?: boolean; retentionDays?: RecentVisitRetention }): Promise<RecentVisitSettings & { removed: number }> {
      return request(`/v1/workspaces/${workspaceId}/recent-visits/settings`, { method: 'PUT', body }) as Promise<RecentVisitSettings & { removed: number }>
    },
    /** How many visits a shorter retention would remove now; nothing is changed. */
    previewRecentVisitRetention(workspaceId: string, days: RecentVisitRetention): Promise<{ count: number }> {
      return request(`/v1/workspaces/${workspaceId}/recent-visits/retention-preview`, { query: { days } }) as Promise<{ count: number }>
    },
    moveProjectPin(projectId: string, pinId: string, beforePinId: string | null): Promise<ProjectPins> {
      return request(`/v1/projects/${projectId}/pins/order`, { method: 'POST', body: { pinId, beforePinId } }) as Promise<ProjectPins>
    },
    /** Moves the page, and the pages below it that the person manages, to the trash. */
    deleteDoc(docId: string): Promise<void> {
      return request(`/v1/docs/${docId}`, { method: 'DELETE' }).then(() => undefined)
    },
    /** The pages of the Workspace in the trash that the person may read, newest first. */
    getDocTrash(workspaceId: string, query: { projectId?: string; cursor?: string; limit?: number } = {}): Promise<DocTrashPage> {
      return request(`/v1/workspaces/${workspaceId}/docs/trash`, { query }) as Promise<DocTrashPage>
    },
    /** The places a page in the trash can be restored to (`q` narrows the pages by title). */
    getDocRestorePlaces(docId: string, q?: string): Promise<DocRestorePlaces> {
      return request(`/v1/docs/${docId}/restore-places`, { query: { q } }) as Promise<DocRestorePlaces>
    },
    /**
     * Restores a page from the trash: where it was without `parentId`, under a page with it, at the top with `null`. A
     * refusal is `restore_place_required` (choose a place), `no_restore_place`, `not_trashed`, `project_archived`.
     */
    restoreDoc(docId: string, place?: { parentId: string | null }): Promise<DocRestoreResult> {
      return request(`/v1/docs/${docId}/restore`, { method: 'POST', body: place }) as Promise<DocRestoreResult>
    },
    /** What erasing the page would remove and keep. */
    getDocPurgePreview(docId: string): Promise<DocPurgePreview> {
      return request(`/v1/docs/${docId}/purge-preview`) as Promise<DocPurgePreview>
    },
    /** Erases a page in the trash for good. `reauth_required` when the sign-in is not recent. */
    purgeDoc(docId: string): Promise<{ id: string; filesErased: number; filesKept: number }> {
      return request(`/v1/docs/${docId}/purge`, { method: 'POST' }) as Promise<{ id: string; filesErased: number; filesKept: number }>
    },
    /** `expected` is what was read of the page's sharing; the server asks for it when a change gives more people access. */
    setDocVisibility(docId: string, visibility: DocVisibility, scope: { scopeProjectId?: string | null; scopeTeamId?: string | null } = {}, expected?: { visibility: DocVisibility; scopeProjectId: string | null; scopeTeamId: string | null }): Promise<DocPage> {
      return request(`/v1/docs/${docId}/visibility`, { method: 'PUT', body: { visibility, ...scope, expected } }) as Promise<DocPage>
    },
    /** Visibility and participants in one change, against what was read of both: all of it or nothing. */
    setDocAccess(
      docId: string,
      next: { visibility: DocVisibility; scopeProjectId: string | null; scopeTeamId: string | null; participants: Array<{ userId: string; role: DocAccessRole }> },
      expected: { visibility: DocVisibility; scopeProjectId: string | null; scopeTeamId: string | null; participants: Array<{ userId: string; role: DocAccessRole }> },
    ): Promise<void> {
      return request(`/v1/docs/${docId}/access`, { method: 'PUT', body: { ...next, expected } }).then(() => undefined)
    },
    getDocParticipants(docId: string): Promise<DocParticipant[]> {
      return request(`/v1/docs/${docId}/participants`) as Promise<DocParticipant[]>
    },
    getDocComments(docId: string, cursor?: string): Promise<{ items: DocComment[]; nextCursor: string | null }> {
      return request(`/v1/docs/${docId}/comments`, { query: { cursor, limit: 100 } }) as Promise<{ items: DocComment[]; nextCursor: string | null }>
    },
    /** With `idempotencyKey`, sending the same comment again (an answer that was lost) answers the one it made. */
    createDocComment(docId: string, bodyMd: string, fileIds: string[] = [], idempotencyKey?: string): Promise<DocComment> {
      return request(`/v1/docs/${docId}/comments`, { method: 'POST', body: fileIds.length > 0 ? { bodyMd, fileIds } : { bodyMd }, idempotencyKey }) as Promise<DocComment>
    },
    editDocComment(docId: string, commentId: string, bodyMd: string, expectedVersion?: number, fileIds: string[] = []): Promise<DocComment> {
      return request(`/v1/docs/${docId}/comments/${commentId}`, { method: 'PATCH', body: { bodyMd, expectedVersion, ...(fileIds.length ? { fileIds } : {}) } }) as Promise<DocComment>
    },
    deleteDocComment(docId: string, commentId: string): Promise<void> {
      return request(`/v1/docs/${docId}/comments/${commentId}`, { method: 'DELETE' }).then(() => undefined)
    },
    getDocTemplates(workspaceId: string): Promise<DocTemplate[]> {
      return request(`/v1/workspaces/${workspaceId}/doc-templates`) as Promise<DocTemplate[]>
    },
    getDocTemplate(workspaceId: string, templateId: string, signal?: AbortSignal): Promise<DocTemplateDetail> {
      return request(`/v1/workspaces/${workspaceId}/doc-templates/${templateId}`, { signal }) as Promise<DocTemplateDetail>
    },
    createDocTemplate(workspaceId: string, name: string, fromDocId: string): Promise<DocTemplate> {
      return request(`/v1/workspaces/${workspaceId}/doc-templates`, { method: 'POST', body: { name, fromDocId } }) as Promise<DocTemplate>
    },
    /** Renames a template and/or replaces its content, from the version that was read (409 `version_conflict` otherwise). */
    updateDocTemplate(workspaceId: string, templateId: string, body: { name?: string; contentMd?: string; expectedVersion: number }): Promise<DocTemplateDetail> {
      return request(`/v1/workspaces/${workspaceId}/doc-templates/${templateId}`, { method: 'PATCH', body }) as Promise<DocTemplateDetail>
    },
    deleteDocTemplate(workspaceId: string, templateId: string): Promise<void> {
      return request(`/v1/workspaces/${workspaceId}/doc-templates/${templateId}`, { method: 'DELETE' }).then(() => undefined)
    },
    attachDocFile(docId: string, fileId: string): Promise<void> {
      return request(`/v1/docs/${docId}/files`, { method: 'POST', body: { fileId } }).then(() => undefined)
    },
    convertMarkdown(from: 'doc_v1' | 'richtext_v1', value: unknown, context?: 'document' | 'conversation', signal?: AbortSignal): Promise<MarkdownConversion> {
      return request('/v1/markdown/convert', { method: 'POST', body: { from, value, context }, signal }) as Promise<MarkdownConversion>
    },
    resolveReferences(workspaceId: string, items: Array<{ kind: ReferenceKind; id: string }>): Promise<ResolvedReference[]> {
      return (request(`/v1/workspaces/${workspaceId}/references/resolve`, { method: 'POST', body: { items } }) as Promise<{ items: ResolvedReference[] }>).then((r) => r.items)
    },
    getTicketReferences(ticketId: string, cursor?: string): Promise<{ items: TicketReference[]; nextCursor: string | null }> {
      return request(`/v1/tickets/${ticketId}/references`, { query: { cursor, limit: 20 } }) as Promise<{ items: TicketReference[]; nextCursor: string | null }>
    },
    /** Whether text taken from this Doc (or one of its comments) may go into a Ticket of the Project. 404: not readable. */
    docTicketSource(docId: string, projectId: string, commentId?: string): Promise<{ safe: boolean }> {
      return request(`/v1/docs/${docId}/ticket-source`, { query: { projectId, commentId } }) as Promise<{ safe: boolean }>
    },
    getDocReferences(docId: string, kind: 'DOC' | 'TICKET', cursor?: string): Promise<DocBackrefPage> {
      return request(`/v1/docs/${docId}/references`, { query: { kind, cursor, limit: 20 } }) as Promise<DocBackrefPage>
    },
}
