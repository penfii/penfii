import type { components } from './generated'

/**
 * Types written out of `api/openapi.json` (see `generated.ts`, made by `npm run contract:types`). A model whose
 * schema says everything the client relies on is an alias of its generated type, so a change of the server's
 * schema shows up as a type error here and in the code that uses it. The models still written by hand below
 * are those whose schema is looser than what the server sends (a required list left out, a closed set of
 * values written as a plain string): they stay hand-written until their schema is tightened.
 */
type Schema<Name extends keyof components['schemas']> = components['schemas'][Name]

/** A generated type with some values narrowed to the closed set they really take. Each narrowed key must exist and be a subtype. */
type Narrow<Generated, Narrowed extends { [Key in keyof Narrowed]: Key extends keyof Generated ? (Narrowed[Key] extends Generated[Key] ? Narrowed[Key] : never) : never }> = Omit<Generated, keyof Narrowed> & Narrowed

export type RichTextMark =
  | { type: 'bold' }
  | { type: 'italic' }
  | { type: 'strike' }
  | { type: 'code' }
  | { type: 'link'; attrs: { href: string } }

export type RichTextText = {
  type: 'text'
  text: string
  marks?: RichTextMark[]
}

export type RichTextMention = {
  type: 'mention'
  attrs: {
    occurrenceId: string
    kind: 'USER'
    userId: string
  }
}

/** A Ticket or Doc picked from `@`: kind and id only. The title is resolved for each reader, never stored. */
export type RichTextReference = {
  type: 'reference'
  attrs: {
    kind: 'TICKET' | 'DOC'
    id: string
  }
}

export type RichTextInline = RichTextText | RichTextMention | RichTextReference

export type RichTextParagraph = {
  type: 'paragraph'
  content?: RichTextInline[]
}

export type RichTextHeading = {
  type: 'heading'
  attrs?: { level?: number }
  content?: RichTextInline[]
}

export type RichTextCodeBlock = {
  type: 'codeBlock'
  attrs?: { language?: string | null }
  content?: RichTextText[]
}

export type RichTextListItem = {
  type: 'listItem'
  content?: RichTextBlock[]
}

export type RichTextBulletList = {
  type: 'bulletList'
  content?: RichTextListItem[]
}

export type RichTextOrderedList = {
  type: 'orderedList'
  attrs?: { start?: number }
  content?: RichTextListItem[]
}

export type RichTextBlockquote = {
  type: 'blockquote'
  content?: RichTextBlock[]
}

export type RichTextBlock =
  | RichTextParagraph
  | RichTextHeading
  | RichTextCodeBlock
  | RichTextBulletList
  | RichTextOrderedList
  | RichTextBlockquote

export type RichTextDoc = {
  type: 'doc'
  content: RichTextBlock[]
}

export type ServerInfo = {
  apiVersion: string
  features: unknown
  limits: {
    messageBodyMaxBytes: number | null
    fileMaxBytes: number | null
    sessionTtlSeconds: number | null
  }
}

/**
 * The signed-in person: what `GET /v1/me` returns, the schema `Me` (`User` and the version of their access). The version is
 * optional here because other answers that replace this one in the cache (a profile save) do not carry it; the server
 * always sends it from `GET /v1/me`.
 */
export type Me = User & { accessVersion?: string }

/** A workspace member as every other member may see them. */
export type WorkspacePerson = {
  userId: string
  displayName: string
  email: string
  role: string
  state: string
  jobTitle: string | null
  timeZone: string | null
  statusEmoji: string | null
  statusText: string | null
  statusClearAt: string | null
  hasAvatar: boolean
  teams: Array<{ id: string; name: string }>
}

export type Workspace = {
  id: string
  name: string
  timeZone: string
  /** The signed-in person's role in this Workspace: OWNER, ADMIN or MEMBER. */
  role?: string
}

/** The last e-mail delivery of an invitation link. It is separate from the invitation: FAILED never means the link does not work. */
export type InvitationEmailStatus = 'NOT_CONFIGURED' | 'SENT' | 'FAILED'

/** Why an invitation answer has no link. The first four say the service address (`PENFII_PUBLIC_URL`) cannot give one. */
export type InvitationLinkProblem =
  | 'public_url_not_set'
  | 'public_url_invalid'
  | 'public_url_loopback'
  | 'public_url_insecure_http'
  | 'link_not_recoverable'

/** What creating or re-issuing an invitation answers. The link is only ever in this answer. */
export type InvitationCreated = {
  id: string
  email: string
  role: string
  /** When the link stops working. */
  expiresAt: string
  /** The link to hand over, built by the server from the service address, never from the address the viewer is on. */
  inviteLink?: string
  /** Why there is no `inviteLink`. */
  linkProblem?: InvitationLinkProblem
  /** This answer is for a re-issued invitation: its previous link stopped working. */
  reissued: boolean
  emailStatus: InvitationEmailStatus
  /** A fixed short phrase, with FAILED. */
  emailError?: string
}

/** What became of an invitation's Team step. ARCHIVED and GONE mean the person joined the Workspace only. */
export type InvitationTeamOutcome = Schema<'InvitationTeamOutcome'>

/** One Project linked to a Team, as the viewer sees it: the Team's role and the viewer's own access only. */
export type TeamProject = Schema<'TeamProject'>

export type Team = {
  id: string
  name: string
  /** Optional plain text. */
  description?: string | null
  /** Set while the Team is archived. */
  archivedAt?: string | null
  /** Department this team is shown under. Null means it is not placed. A department grants no access. */
  departmentId?: string | null
}

/** A display-only branch of the organization. It does not grant access. */
export type Department = {
  id: string
  workspaceId: string
  parentId: string | null
  name: string
  position: number
}

export type Project = {
  id: string
  name: string
  /** Fixed, upper case Ticket Key prefix such as `PFI`. */
  ticketPrefix?: string
  teamIds: string[]
  /** Whether the person takes part in the Project. Everyone in the Workspace finds it; only participants open it. */
  participating?: boolean
  /** Whether the person is a Project admin (settings, workflow, trash, channels). */
  canManage?: boolean
  /** Whether the person may create and edit Tickets in it (Project editor or admin); a viewer reads only. */
  canEdit?: boolean
  /** When the Project was archived. An archived Project is read-only; it stays readable and linkable. */
  archivedAt?: string | null
  /** Who archived it (a Workspace member's id). */
  archivedBy?: string | null
  createdAt?: string
  /** For a Project the person does not take part in and that has contactable admins: up to three to ask (display name and avatar only). */
  joinContacts?: ProjectJoinContacts
}

export type PrefixStatus = { value: string; valid: boolean; available: boolean }

/** A Prefix suggested for a Project name, and whether a typed one can be used. */
export type PrefixCheck = { suggestion: string | null; prefix: PrefixStatus | null }

export type WorkflowState = {
  id: string
  projectId: string
  name: string
  category: 'NOT_STARTED' | 'IN_PROGRESS' | 'DONE' | 'CANCELED'
  position: number
  isInitial: boolean
  /** Warning-only limit on the Tickets a viewer sees in this State. */
  wipLimit: number | null
}

export type TicketLabel = { id: string; name: string; color: string | null; groupId?: string | null }

/** An existing Ticket that can be added as a child of an Epic or a Task now (PFI-168). */
export type ChildCandidate = Schema<'ChildCandidate'>
export type ChildCandidates = Schema<'ChildCandidates'>

/** A Project's ticket template (PFI-150) and a label group (PFI-169). */
export type TicketTemplate = Schema<'TicketTemplate'>
export type TicketTemplateProblem = Schema<'TicketTemplateProblem'>
export type LabelGroup = Schema<'LabelGroup'>
export type LabelSelection = LabelGroup['selection']

export type HierarchyKind = 'EPIC' | 'TASK' | 'SUBTASK'

export type TicketType = { id: string; name: string; color: string | null }

/** A related Ticket the viewer can see, for example a parent. */
export type TicketRef = Narrow<Schema<'TicketRef'>, { hierarchyKind: HierarchyKind }>

/** Direct children the viewer can see. Hidden children are never counted. */
export type ChildSummary = Schema<'ChildSummary'>

export type ProjectMember = { userId: string; displayName: string }

export type EstimateUnit = 'NONE' | 'POINTS' | 'HOURS'

/** A Task estimate: a decimal string with at most two decimals, in the Project unit it was written in. */
export type TicketEstimate = Schema<'TicketEstimate'>

/**
 * A planned schedule in working minutes. `plannedEndAt` is never stored: the server derives it from
 * the Project's current calendar and sets it only when one Ticket is read or changed (null in
 * lists, without a calendar, or beyond the five-year horizon).
 */
export type TicketSchedule = {
  plannedStartAt: string | null
  durationMinutes: number | null
  /** A schedule node of duration 0. It is not a Project Milestone. */
  isScheduleMilestone: boolean
  plannedEndAt?: string | null
}

/** An estimate as sent. `unit`, when given, must be the Project's unit. */
export type EstimateInput = Schema<'EstimateInput'>

/** A schedule as sent. `plannedEndAt` is derived by the server and ignored if sent. */
export type ScheduleInput = Schema<'ScheduleInput'>

export type Ticket = {
  id: string
  workspaceId: string
  projectId: string
  channelId: string | null
  key: string
  title: string
  /** Markdown, exactly as written. */
  descriptionMd: string
  hierarchyKind: HierarchyKind
  parentId: string | null
  statusId: string
  assigneeId: string | null
  assigneeName: string | null
  labels: TicketLabel[]
  priority: string | null
  dueOn: string | null
  ticketType: TicketType | null
  parent: TicketRef | null
  childSummary: ChildSummary
  dependencies: DependencySummary
  /** Current Sprint. A Subtask shows its parent Task's Sprint. */
  sprint: SprintRef | null
  milestones: MilestoneRef[]
  /** When the Ticket was last put at the top of the shared order by hand. */
  movedToTopAt?: string | null
  /** Task only; null is unestimated, a value of "0" is an explicit 0. */
  estimate?: TicketEstimate | null
  schedule?: TicketSchedule | null
  revisionNo: number
  createdAt: string
  updatedAt: string
  /** Set while the Ticket is archived: readable, read-only, out of the default lists. */
  archivedAt?: string | null
  /** The chat message the Ticket was made from: only in the single Ticket read, and only when that message can be read. */
  origin?: TicketOrigin
  /** Who made the Ticket, and who asked for the work (the creator until someone changes it). */
  creatorId?: string | null
  creatorName?: string | null
  requesterId?: string | null
  requesterName?: string | null
  /** The Ticket this one was copied from: only in the single Ticket read, and only when that Ticket can be read. */
  copiedFrom?: TicketRef
}

/**
 * A Ticket as the Board lists it: every field but `descriptionMd`, which no card or row shows. A Ticket that needs its
 * description (the panel, an edit) is read on its own; a missing description here never means an empty one.
 */
export type BoardTicket = Omit<Ticket, 'descriptionMd'>

/** Where a Ticket made from chat came from: the message (a reply keeps its own id) and its thread. */
export type TicketOrigin = { messageId: string; conversationId: string; threadRootId: string | null }

/** Dependency counts the viewer can see. A Ticket they cannot see is never counted. */
export type DependencySummary = Schema<'DependencySummary'>

export type SprintState = 'PLANNED' | 'ACTIVE' | 'COMPLETED' | 'CANCELED'
export type PlanningDeletePreview = Schema<'PlanningDeletePreview'>
export type PlanningDeleteBody = Schema<'PlanningDeleteBody'>
export type SprintRef = Narrow<Schema<'SprintRef'>, { state: SprintState }>

export type MilestoneState = 'OPEN' | 'REACHED' | 'CANCELED'
export type MilestoneRef = Narrow<Schema<'MilestoneRef'>, { state: MilestoneState }>

export type BoardColumn = {
  id: string
  name: string
  category: WorkflowState['category']
  position: number
  /** Kept for the single-state column the server sends today. */
  stateId: string
  /** Workflow states shown in this column. A column may map to several states. */
  stateIds: string[]
  /** Tickets the server counted for this viewer before any View filter. */
  ticketCount: number
  wipLimit: number | null
  tickets: BoardTicket[]
  /** Mirror cards this viewer may see in the column. Not tickets: no count or WIP limit includes them. */
  mirrorCount?: number
  mirrors?: MirrorCard[]
}

export type MirrorProject = { id: string; name: string; prefix: string }
export type MirrorStatus = { id: string; name: string; category: string }
/** One Mirror on a Board: the source Ticket as the viewer reads it, shown in another Project's column. */
export type MirrorCard = {
  mirrorId: string
  ticket: BoardTicket
  sourceProject: MirrorProject
  sourceStatus: MirrorStatus
  placementStatusId: string
  sortKey: string
  version: number
  canPlace: boolean
  canRemove: boolean
}
/** One placement of a Ticket, as its detail lists it. */
export type TicketMirror = { id: string; project: MirrorProject; status: MirrorStatus; version: number; canPlace: boolean; canRemove: boolean; sourceArchived: boolean }

/** The unread counts and DM previews of some conversations, as the Space gives them (PFI-222). */
export type ConversationCounts = Schema<'ConversationCounts'>

/** The cards of some Tickets, in Board order with the absent ones last (PFI-221). */
export type BoardCards = {
  projectId: string
  workflowVersion: number
  cards: Array<{
    id: string
    /** `null`: the Board holds no such card for this person. */
    ticket: BoardTicket | null
    /** The card just above it in its column, `null` for the first one. */
    afterId: string | null
  }>
}

export type ProjectBoard = {
  projectId: string
  workflowVersion: number
  /** The Project's estimate unit; Task estimates are written in it. */
  estimateUnit?: EstimateUnit
  canEdit: boolean
  canManageWorkflow: boolean
  states: WorkflowState[]
  columns: BoardColumn[]
}

export type TicketComment = {
  version: number
  id: string
  ticketId: string
  authorId: string
  authorName: string | null
  /** Markdown, exactly as written. */
  bodyMd: string
  createdAt: string
  editedAt: string | null
  attachments: TicketAttachment[]
  /** What the requester may do: only the author edits; the author, a Project admin and a channel manager delete. */
  canEdit: boolean
  canDelete: boolean
}

/** A file on a Ticket's body (`commentId` null) or on one of its comments. Download it through `/v1/attachments/{id}/content`. */
export type TicketAttachment = Schema<'TicketAttachment'>

export type TicketField =
  | 'title'
  | 'description'
  | 'status'
  | 'type'
  | 'priority'
  | 'assignee'
  | 'dueOn'
  | 'labels'
  | 'parent'
  | 'estimate'
  | 'schedule'

/**
 * One changed field with values a person can read. Labels are a list of names, an estimate is
 * `[value, unit]`, a schedule is `[plannedStartAt, durationMinutes, 'milestone' or '']`
 * with an empty string where a part is not set.
 */
export type FieldChange = { field: TicketField; from: string | string[] | null; to: string | string[] | null }

export type TicketActivity = {
  id: string
  ticketId: string
  revisionNo: number | null
  activityKind: string
  actorUserId: string | null
  actorName: string | null
  data: Record<string, unknown>
  /** Name of the MCP client that did this on the person's behalf; absent for work done in Penfii. */
  via?: string
  changes: FieldChange[]
  occurredAt: string
}

export type ActivityPage = { items: TicketActivity[]; nextCursor: string | null }

/** A History entry. Values stay on the server until one revision is opened. */
export type RevisionSummary = {
  revisionNo: number
  actorUserId: string | null
  actorName: string | null
  recordedAt: string
  changedFields: TicketField[]
  restoreSourceRevisionNo: number | null
  /** Name of the MCP client that made this version for the person, when one did. */
  via?: string
}

export type RevisionPage = { items: RevisionSummary[]; nextBefore: number | null }

export type RestorableField = { field: TicketField; applicable: boolean; reason: string | null }

export type RevisionDetail = {
  revisionNo: number
  currentRevisionNo: number
  actorUserId: string | null
  actorName: string | null
  recordedAt: string
  restoreSourceRevisionNo: number | null
  changesFromPrevious: FieldChange[]
  /** `from` is the value at this revision, `to` the value now. */
  changesToCurrent: FieldChange[]
  restorable: RestorableField[]
}

export type ChannelVisibility = 'PUBLIC' | 'PRIVATE'

export type Channel = {
  id: string
  name: string
  description?: string | null
  visibility: ChannelVisibility
  teamId: string | null
  projectId: string | null
  /** Channel membership role when the caller has one. */
  role?: string | null
  /** Set only when the server sends a boolean. Absent means membership is unknown. */
  joined?: boolean
  /** Whether any member, not only a manager, may put people into the channel. */
  allowMemberInvites?: boolean
  /** When the channel itself was archived (its Project or Team may make it read-only too). */
  archivedAt?: string | null
  /** Who archived it (a Workspace member's id). */
  archivedBy?: string | null
  /** Conversation to open. Falls back to `id` when the server omits it. */
  conversationId: string
  unreadCount: number
}

/** One person of a channel. `role` is `MANAGER` or `MEMBER`. */
export type ChannelMember = {
  userId: string
  displayName: string
  role: 'MANAGER' | 'MEMBER'
  joinedAt: string
}

export type ConversationPeer = Schema<'ConversationPeer'>

export type Dm = {
  id: string
  memberIds: string[]
  /** Conversation to open. Falls back to `id` when the server omits it. */
  conversationId: string
  peers: ConversationPeer[]
  lastMessagePreview: string | null
  lastMessageAt: string | null
  /** Null when the server omits the counter. Zero means no message has been sent. */
  lastMessageSeq: number | null
  unreadCount: number
}

export type Space = {
  teams: Team[]
  projects: Project[]
  channels: Channel[]
  dms: Dm[]
}

export type Conversation = {
  id: string
  generation: number | null
  readThroughSeq: number | null
  manualUnreadFromSeq: number | null
  title: string | null
  kind: string | null
  /** Change log cursor at the moment this snapshot was read. The live socket starts just after it. */
  lastChangeSeq: number
}

export type Reaction = {
  emoji: string
  count: number
  reactedByMe: boolean
  userIds: string[]
}

export type Message = {
  id: string
  streamSeq: number
  authorId: string
  authorDisplayName: string
  authorKind: 'HUMAN' | 'INTEGRATION'
  version: number
  deleted: boolean
  /** Markdown; null when the message is deleted. */
  bodyMd: string | null
  createdAt: string
  editedAt: string | null
  replyCount: number
  /** When the newest reply was written; null without replies. */
  lastReplyAt?: string | null
  replyToId: string | null
  threadRootId: string | null
  reactions: Reaction[]
  attachments: MessageAttachment[]
}

export type CreateWebhookRequest = Schema<'CreateWebhookRequest'>

export type Webhook = {
  id: string
  channelId: string
  name: string
  authMode: string
  actorId: string
  actorDisplayName: string
  revoked: boolean
  createdAt: string
  rotatedAt: string | null
}

export type WebhookCreated = {
  webhook: Webhook
  secret: string
}

export type WebhookList = {
  items: Webhook[]
}

export type MessageAttachment = Schema<'MessageAttachment'>

export type FileObject = {
  id: string
  generation: number
  filename: string
  byteSize: number
  mime: string | null
  state: string
}

export type User = Schema<'User'>
export type RichText = RichTextDoc

export type ReadState = {
  generation: number
  readThroughSeq: number
  manualUnreadFromSeq: number | null
}

export type Draft = {
  id: string
  generation: string
  version: number
  consumedVersion: number
  state: string
  payload: DraftPayload
}

export type MessageVersion = {
  version: number
  bodyMd: string
  editedAt: string | null
}

export type MessageHistory = {
  versions: MessageVersion[]
}

export type SendMessageRequest = {
  bodyMd: string
  threadRootId: string | null
  replyToId: string | null
  fileIds?: string[]
}

export type EditMessageRequest = {
  expectedVersion: number
  bodyMd: string
}

export type ReactionRequest = Schema<'ReactionRequest'>

export type ReadRequest = {
  generation: number
  readThroughSeq: number
  scope: 'auto' | 'explicit'
  observed: true
}

export type ReadResult = {
  generation: number
  readThroughSeq: number | null
  manualUnreadFromSeq: number | null
}

export type ManualUnreadRequest = {
  fromSeq: number
}

export type ConversationChange = {
  conversationId: string
  changeSeq: number
  messageId: string
  messageVersion: number
  changeKind: string
}

export type ClientHello = {
  v: 1
  type: 'hello'
  afterChangeSeq: number
}

export type ServerFrame =
  | {
      v: 1
      type: 'conversation.change'
      conversationId: string
      changeSeq: number
      messageId: string
      messageVersion: number
      changeKind: string
    }
  | { v: 1; type: 'resync_required' }

export type DraftPayload = {
  schemaVersion: 2
  /** Markdown. */
  body: string
}

export type DraftRecord = {
  contextKind: string
  contextId: string
  generation: string
  version: number
  payload: DraftPayload
}

export type PutDraftRequest = {
  contextKind: string
  contextId: string
  /** The input session: a time-ordered UUID the client makes when the box goes from empty to typed. */
  generation: string
  expectedVersion?: number
  payload: DraftPayload
}

export type DraftPointer = {
  generation: string
  version: number
}

/** A Ticket or Doc that `@` may offer: only what the writer can read now. */
export type ReferenceCandidate = {
  kind: 'TICKET' | 'DOC'
  id: string
  title: string
  key: string | null
  context: string | null
  status: string | null
  restricted: boolean
  /** When a Doc last changed (none for a Ticket). */
  updatedAt: string | null
}
/** Each kind is bounded; `more*` says only whether more readable items match, never how many. */
export type ReferenceCandidates = { tickets: ReferenceCandidate[]; moreTickets: boolean; docs: ReferenceCandidate[]; moreDocs: boolean }

/** Where a message sits in its conversation, for opening it in place. */
export type MessageLocation = {
  conversationId: string
  messageId: string
  /** The thread root, when the message is a reply. */
  threadRootId: string | null
  streamSeq: number
  /** The position on the conversation's root timeline: the message's own, or its thread root's. */
  rootStreamSeq: number
}

export type ThreadPage = {
  generation: number | null
  messages: Message[]
}

export type DirectoryPerson = {
  id: string
  displayName: string
  username: string | null
  email: string
  organizationId: string
  organizationName: string
  affiliation: string[]
}

export type DirectoryOrganization = {
  id: string
  name: string
  timeZone: string
  memberCount: number
}

export type DirectoryMessageHit = {
  id: string
  conversationId: string
  authorId: string
  authorName: string
  snippet: string
  createdAt: string
}

export type DirectoryHit = {
  type: 'person' | 'organization' | 'message'
  id: string
  title: string
  subtitle: string
  person?: DirectoryPerson
  organization?: DirectoryOrganization
  message?: DirectoryMessageHit
}

export type DirectorySearch = {
  query: string
  results: DirectoryHit[]
}

export type OrganizationDirectory = {
  organization: DirectoryOrganization
  members: DirectoryPerson[]
}

export type DependencyEdge = {
  id: string
  ticket: TicketRef
  stateName: string
  stateCategory: WorkflowState['category']
  /** Whether this edge lets the waiting Ticket complete (predecessor DONE, or the relation is waived). */
  satisfied: boolean
  createdAt: string
  /** BLOCKS is a forced dependency; RELATED is a plain link that never blocks. */
  kind: 'BLOCKS' | 'RELATED'
  waived: boolean
  waiveReason: string | null
  /** The predecessor was canceled: completion can never satisfy this edge. */
  predecessorCanceled: boolean
  /** The relation no longer fits the Tickets' visibility and needs a person to look at it. */
  needsReview: boolean
}

export type TicketDependencies = {
  ticketId: string
  /** Predecessors this Ticket waits for. */
  blockedBy: DependencyEdge[]
  /** Tickets that wait for this one. */
  blocks: DependencyEdge[]
  /** Plain RELATED links, in both directions. */
  related: DependencyEdge[]
  canEdit: boolean
  /** Whether the viewer may waive or restore a dependency here (a Project admin). */
  canWaive: boolean
}

export type ViewFilter = {
  /** Any of these labels (the older, flat condition). */
  labelIds: string[]
  /** Grouped label conditions (PFI-169): any of a set's labels, or none of its group; every set has to hold. Absent in older Views. */
  labelSets?: LabelSet[]
  assigneeIds: string[]
  unassigned: boolean
  priorities: string[]
  typeIds: string[]
  kinds: HierarchyKind[]
  sprintIds: string[]
  noSprint: boolean
  milestoneIds: string[]
  blocked: boolean | null
  text: string | null
  /** State categories; the same words mean the same thing in every Project. */
  categories: WorkflowState['category'][]
  /** Channels of the Project (Project scope only). */
  channelIds: string[]
  /** Projects of a Team or Workspace scope. */
  projectIds: string[]
  /** Has an estimate, has none, or compares (inside one Project only). Absent in older Views. */
  estimate?: EstimateFilter | null
}

/**
 * One grouped label condition. The ids are kept as they were chosen, so moving a label to another group later does not change
 * what a saved View means; `includeNone` names the group whose "no value" choice is part of the set.
 */
export type LabelSet = { labelIds: string[]; includeNone?: string | null }

export type EstimateFilter = { op: 'SET' | 'UNSET' | 'GTE' | 'LTE'; value?: string | null }

/** `LABEL_GROUP` groups by the Label group named in the definition's `labelGroupId` (Project Views only). */
export type ViewGroup = 'NONE' | 'STATUS' | 'CATEGORY' | 'PROJECT' | 'MILESTONE' | 'ASSIGNEE' | 'PRIORITY' | 'SPRINT' | 'LABEL_GROUP'
export type ViewSortField = 'RANK' | 'PRIORITY' | 'DUE_ON' | 'CREATED' | 'UPDATED' | 'TITLE' | 'ESTIMATE'
export type ViewLayout = 'BOARD' | 'LIST' | 'TABLE'
export type TableColumn = 'KEY' | 'TITLE' | 'STATE' | 'ASSIGNEE' | 'PRIORITY' | 'LABELS' | 'PROJECT' | 'CHANNEL' | 'SPRINT' | 'MILESTONE' | 'PARENT' | 'DUE_ON' | 'ESTIMATE'

/** How a View presents what it selects. Display never changes which Tickets are shown. */
export type ViewDisplay = {
  /** Show Subtasks as Tickets of their own. */
  subtasks: boolean
  compact: boolean
  /** Properties a Table shows; empty means the default set. */
  columns: TableColumn[]
}

/** How a View shows Tickets: which ones, grouped how, in what order, presented how (schema v2). */
export type ViewDefinition = {
  filter: ViewFilter
  group: ViewGroup
  sort: { field: ViewSortField; dir: 'ASC' | 'DESC' }
  display: ViewDisplay
  /** The Label group a `LABEL_GROUP` grouping is by. */
  labelGroupId?: string | null
}

export type ViewTargetKind = 'PROJECT' | 'TEAM' | 'WORKSPACE'

export type ProjectView = {
  id: string
  /** Null for a Team or Workspace View. */
  projectId: string | null
  targetKind: ViewTargetKind
  teamId: string | null
  name: string
  layout: ViewLayout
  scope: 'PERSONAL' | 'PROJECT'
  ownerId: string
  definition: ViewDefinition
  /** The Label group the stored View was grouped by, when it has been deleted: `definition` already shows the default grouping. */
  missingLabelGroupId?: string | null
  missingPlanningIds?: string[]
  version: number
  canEdit: boolean
  createdAt: string
  updatedAt: string
}

export type Sprint = {
  id: string
  projectId: string
  name: string
  goal: string | null
  state: SprintState
  startsOn: string
  endsOn: string
  version: number
  startedAt: string | null
  endedAt: string | null
  /** IANA zone the Sprint's days are counted in; fixed when it starts. */
  timeZone?: string
  /** Copied from the Project when created; fixed when the Sprint starts. */
  estimateUnit?: EstimateUnit
}

export type Milestone = {
  id: string
  projectId: string
  name: string
  description: string | null
  targetOn: string | null
  state: MilestoneState
  /** When it became REACHED. Null if it is not reached, or it was reached before this was recorded. */
  reachedAt?: string | null
  version: number
}

export type ProjectPlanning = {
  canManage: boolean
  sprints: Sprint[]
  milestones: Milestone[]
}

/** Where a dragged Ticket lands in the Project's shared order. At most one is given. */
export type MovePlacement = { afterId?: string; beforeId?: string; position?: 'first' | 'last' }

/** What closing a Sprint would do, shown before the person confirms. */
export type SprintTarget = { id: string; name: string; state: SprintState; startsOn: string }

export type SprintClosePreview = {
  sprintId: string
  sprintVersion: number
  done: TicketRef[]
  canceled: TicketRef[]
  /** Unfinished Tasks the viewer can see. Others are released and never listed or counted. */
  unfinished: TicketRef[]
  targets: SprintTarget[]
  /** The next Sprint, or null (the backlog). */
  defaultTargetId: string | null
}

export type SprintOutcome = 'DONE' | 'CANCELED' | 'NOT_DONE' | 'REMOVED'

export type SprintResult = {
  ticket: TicketRef
  outcome: SprintOutcome | null
  carriedTo: SprintTarget | null
  carriedFrom: SprintTarget | null
  needsNextAssignment: boolean
  inBaseline: boolean
  assignedAt: string
  endedAt: string | null
}

export type SprintResults = {
  sprint: Sprint
  baselineCount: number | null
  baselineRecordedAt: string | null
  results: SprintResult[]
}

/** A Ticket in a Team or Workspace scope with the places it lives in. */
export type ScopedTicket = Ticket & {
  projectName: string
  channelName: string | null
  stateName: string
  stateCategory: WorkflowState['category']
  /** Whether the viewer follows this Ticket (Watch). */
  watching?: boolean
}

export type ScopeProject = { id: string; name: string; canEdit: boolean }

export type ScopeDataset = {
  projects: ScopeProject[]
  tickets: ScopedTicket[]
  /** True when the scope holds more Tickets than were returned. */
  truncated: boolean
}

export type ScopeLens = 'ALL' | 'ASSIGNED' | 'CREATED' | 'WATCHING'

export type BulkChange =
  | { type: 'STATUS'; statusId: string }
  | { type: 'ASSIGNEE'; assigneeId: string | null }
  | { type: 'PRIORITY'; priority: string | null }
  | { type: 'ADD_LABELS' | 'REMOVE_LABELS'; labelIds: string[] }
  | { type: 'SPRINT'; sprintId: string | null }
  | { type: 'ADD_MILESTONES' | 'REMOVE_MILESTONES'; milestoneIds: string[] }
  /** `onlyFinished` makes the server refuse (as `not_finished`, for that Ticket alone) one that is no longer Completed or Canceled. */
  | { type: 'ARCHIVE'; onlyFinished?: boolean }
  | { type: 'TRASH' }

export type BulkItemResult = { ticketId: string; key: string | null; ok: boolean; code: string | null; message: string | null }
export type BulkResult = { total: number; succeeded: number; failed: number; items: BulkItemResult[] }

/** What a Favorite can point at. DM is the conversation id of a direct message; DOC a Doc page. */
export type SavedKind = 'PROJECT' | 'TEAM' | 'TICKET' | 'VIEW' | 'CHANNEL' | 'DM' | 'DOC'
/** What Later can hold. */
export type LaterKind = 'TICKET' | 'MESSAGE' | 'FILE'

/** What a personal shortcut points at. A target the viewer can no longer open has no title. */
export type SavedRef = {
  kind: SavedKind | LaterKind
  targetId: string
  available: boolean
  title: string | null
  subtitle: string | null
  projectId: string | null
  teamId: string | null
  viewTarget: ViewTargetKind | null
  layout: ViewLayout | null
  /** For a Message or File: where to open it. */
  conversationId?: string | null
  threadRootId?: string | null
  messageId?: string | null
  /** For a Message: where it was written. */
  place?: MessagePlace
}

/** Where a message was written: a channel by name, or a DM, and whether it is a thread reply. */
export type MessagePlace = { kind: 'CHANNEL' | 'DM'; name: string | null; thread: boolean }

type SavedRefBase = Omit<SavedRef, 'kind'>
export type FavoriteItem = SavedRefBase & { kind: SavedKind; position: number; createdAt: string; folderId?: string | null }
export type FavoriteFolder = { id: string; name: string; position: number }

export type LaterState = 'ACTIVE' | 'DONE' | 'ARCHIVED'
export type ReminderInfo = { id: string; dueAt: string; timeZone: string; state: 'SCHEDULED' | 'FIRED' | 'CANCELED'; version: number; firedAt: string | null }
export type LaterItem = SavedRefBase & {
  kind: LaterKind
  id: string
  note: string | null
  state: LaterState
  version: number
  createdAt: string
  updatedAt: string
  reminder?: ReminderInfo | null
}

export type PinItem = {
  id: string
  kind: 'TICKET' | 'URL' | 'DOC'
  title: string
  url: string | null
  ticket: TicketRef | null
  /** A key doc: the page's live title, present only for someone who may read it. */
  doc?: { id: string; title: string } | null
  position: number
  pinnedBy: string
  createdAt: string
}

export type ProjectPins = { canManage: boolean; pins: PinItem[] }

/** One unsent message of the caller, for the Drafts list. */
export type DraftItem = {
  id: string
  contextKind: 'CHANNEL_COMPOSE' | 'THREAD_COMPOSE' | 'DM_COMPOSE'
  contextId: string
  conversationId: string
  threadRootId: string | null
  /** Channel name; null for a direct message. */
  title: string | null
  projectId: string | null
  preview: string
  updatedAt: string
}

export type StoredDraft = {
  id: string
  contextKind: string
  contextId: string
  generation: string
  version: number
  consumedVersion: number
  state: string
  payload: DraftPayload
  updatedAt: string
}


// ---- Search ----------------------------------------------------------------------------------------

export type SpaceLifecycle = Schema<'SpaceLifecycle'>
export type SpaceLifecycleState = Schema<'SpaceLifecycleState'>
export type SpaceLifecycleCommand = 'archive' | 'unarchive' | 'trash' | 'restore-from-trash'
export type SpaceLifecycleExpected = NonNullable<Schema<'SpaceLifecycleRequest'>['expectedState']>
export type TrashedSpace = Schema<'TrashedSpace'>
export type ArchivedSpace = Schema<'ArchivedSpace'>
export type SpaceArchive = Schema<'SpaceArchive'>
export type SpacePurgeRequest = Schema<'SpacePurgeRequest'>
export type SpacePurgeCounts = Schema<'SpacePurgeCounts'>
export type SpacePurgeImpact = Schema<'SpacePurgeImpact'>
export type SpacePurgeResult = Schema<'SpacePurgeResult'>
export type TrashSettings = Schema<'TrashSettings'>
export type TrashSettingsUpdate = Schema<'TrashSettingsUpdate'>
export type ProjectJoinGuide = Schema<'ProjectJoinGuide'>
export type JoinGuideContact = Schema<'JoinGuideContact'>
export type ProjectJoinContacts = Schema<'ProjectJoinContacts'>

export type SearchTab = 'all' | 'message' | 'ticket' | 'file' | 'space' | 'view' | 'person' | 'doc'
export type SearchSegment = { text: string; hit: boolean }
export type SearchResult = {
  kind: 'message' | 'ticket' | 'file' | 'space' | 'view' | 'person' | 'doc'
  id: string
  title: string
  subtitle: string | null
  snippet: SearchSegment[]
  createdAt: string | null
  /** True for a hit inside an archived Project or channel (or the place itself); files carry no mark. */
  archived?: boolean
  fields: Record<string, unknown>
}
export type SearchResponse = {
  query: string
  normalized: unknown
  results: SearchResult[]
  nextCursor: string | null
  status: { ready: boolean; unavailableKinds: string[]; stale: boolean }
}

// ---- Inbox, Watch, notification preferences -----------------------------------------------------------

/** The notification types a person can filter by. A notification has one kind; a type is a set of kinds. */
export type InboxType = 'mentions' | 'replies' | 'assignments' | 'reminders' | 'invitations'
/** What the server accepts as `filter`: one type, `all`, or the old `watching` (kept for old links; not a type shown to people). */
export type InboxFilter = 'all' | InboxType | 'watching'
/** `inbox` lists what is not archived; `archived` lists the archive. */
export type InboxView = 'inbox' | 'archived'
export type InboxKind =
  | 'mention.user'
  | 'reply.direct'
  | 'thread.reply'
  | 'dm.message'
  | 'ticket.assigned'
  | 'ticket.commented'
  | 'ticket.status_changed'
  | 'ticket.field_changed'
  | 'dependency.released'
  | 'sprint.started'
  | 'sprint.closed'
  | 'reminder.due'
  | 'channel.invited'
  | 'automation.rule_suspended'
  | 'automation.notice'
export type InboxLink =
  /** `commentId`: a mention in a Ticket comment. */
  | { type: 'ticket'; ticketId: string; projectId: string | null; commentId?: string }
  | { type: 'message'; messageId: string; conversationId: string | null; threadRootId: string | null }
  | { type: 'project'; projectId: string }
  | { type: 'doc'; docId: string; commentId: string | null }
export type InboxItem = {
  id: string
  kind: InboxKind
  state: 'UNREAD' | 'READ' | 'ARCHIVED'
  snoozedUntil: string | null
  /** When it was archived (only archived items; creation time for items archived before it was recorded). */
  archivedAt: string | null
  createdAt: string
  version: number
  /** `kind` is `INTEGRATION` for a webhook, whose name is chosen by whoever made it. */
  actor: { id: string; name: string; kind?: 'HUMAN' | 'INTEGRATION' } | null
  subject: { kind: 'TICKET' | 'MESSAGE' | 'PROJECT' | 'FILE' | 'DOC'; id: string; title: string }
  params: Record<string, unknown>
  link: InboxLink
  /** For a message, or a file shared in one: where it was written. */
  place?: MessagePlace
}
export type InboxPage = { items: InboxItem[]; nextCursor: string | null; unreadCount: number; unreadCapped: boolean }

/** One browser/device that receives Web Push for the signed-in person. The keys are never returned. */
export type PushSubscriptionInfo = {
  id: string
  endpoint: string
  label: string | null
  userAgent: string | null
  createdAt: string
  lastSuccessAt: string | null
  lastFailureAt: string | null
}
export type PushPublicKey = { configured: boolean; publicKey: string | null }

export type WatchTargetKind = 'TICKET' | 'PROJECT' | 'THREAD'
export type Subscription = { targetKind: WatchTargetKind; targetId: string; mode: 'AUTO' | 'EXPLICIT' | 'OPT_OUT' | 'NONE'; watching: boolean; version: number }

export type DndSettings = {
  enabled: boolean
  schedule: { days: number[]; start: string; end: string; timeZone: string } | null
  snoozeUntil: string | null
}
export type NotificationPreferences = { level: 'ALL' | 'DIRECT_ONLY'; dnd: DndSettings; external: Record<string, unknown>; version: number; dndActive: boolean }

// ---- Project permissions -------------------------------------------------------------------------------

/** What a person may do in a Project, from the least to the most. */
export type ProjectRole = Schema<'ProjectRole'>

export type PermissionMember = {
  userId: string
  displayName: string
  role: ProjectRole
  source: 'DIRECT'
  canWaiveDependencies: boolean
  canManagePins: boolean
  designatable: boolean
}
export type ProjectPermissions = {
  members: PermissionMember[]
  viaGroups: Array<{ groupId: string; name: string; role: string; memberCount: number }>
  /** The Teams linked to the Project; `role` is what the Project gives the Team's members (null: linked only). */
  teams: Array<{ teamId: string; name: string; role: ProjectRole | null; memberCount: number; archivedAt?: string | null }>
  capabilities: Array<'dependency_waiver' | 'pin_management'>
  recentChanges: Array<{
    at: string
    actorName: string | null
    userName: string | null
    userId: string
    before: { canWaiveDependencies: boolean; canManagePins: boolean }
    after: { canWaiveDependencies: boolean; canManagePins: boolean }
  }>
}

// ---- Docs ---------------------------------------------------------------------------------------

/**
 * Who a page is shared with: the whole Workspace, the people of a Project (narrowed to one of its
 * Teams when `scopeTeamId` is set), or only the people invited by name. Where it was made (`projectId`) is separate.
 */
export type DocVisibility = 'WORKSPACE' | 'PROJECT' | 'RESTRICTED'
/** A VIEWER reads the page and does not edit it. */
export type DocAccessRole = 'MANAGER' | 'EDITOR' | 'VIEWER'

/** DocContent v1 as the server stores it: the saved document. A draft is edited in the browser and replaces it on Save. */
export type DocContent = { schema: 'penfii.doc'; version: 1; blocks: unknown[] }

export type DocNode = {
  id: string
  parentId: string | null
  title: string
  position: number
  visibility: DocVisibility
  projectId: string | null
  updatedAt: string
  /** What the person may do with the page: `edit` also moves and renames it, `manage` deletes and shares it. */
  rights: { edit: boolean; manage: boolean }
}

export type DocPage = {
  id: string
  workspaceId: string
  projectId: string | null
  parentId: string | null
  title: string
  visibility: DocVisibility
  scopeProjectId: string | null
  scopeTeamId: string | null
  position: number
  /** The saved content, Markdown. */
  contentMd: string
  /** The concurrency token Save compares. Unrelated to `latestVersionNo`. */
  revisionNo: number
  /** Only in the answer to a create sent with an Idempotency-Key: the revision the page was created at. `revisionNo` above it means someone has saved since. */
  createdRevisionNo?: number
  /** The page's layout: across the whole space between the panels instead of the reading column. A setting of the page, the same for every reader, apart from `content` and `revisionNo`. Absent from an older server: off. */
  fullWidth?: boolean
  /** The number of the latest Version a person created; null while the page has none. */
  latestVersionNo: number | null
  /** The saved page differs from the latest Version (or there is none yet). */
  hasUnversionedChanges: boolean
  materializedAt: string
  updatedAt: string
  updatedBy: string | null
  createdBy: string
  liveEditing: boolean
  myRole: DocAccessRole | null
  rights: { edit: boolean; manage: boolean }
  /** Present only while the page is in the trash: it is then read-only (`rights.edit` is false) and this says what can be done with it. */
  trash?: DocTrash
}

/** What a person who may read a page in the trash is told about it. Docs are never removed automatically: there is no expiry. */
export type DocTrash = {
  trashedAt: string
  trashedBy: { id: string; name: string } | null
  /** A manager of the page, and its Project (if any) is open. */
  canRestore: boolean
  /** A manager of the page (erasing also needs a recent sign-in). */
  canPurge: boolean
  /** Why a manager cannot restore it now. */
  restoreBlocked: 'project_archived' | null
  /** How many pages a restore brings back, this one included. */
  restorePages: number
  /** Where a restore puts it when that place still works (the title only for a place the person may see); null: the person has to choose. */
  restoreTo: { parentId: string | null; title: string | null } | null
  needsPlace: boolean
  purgeAt: null
}

/** One row of the Workspace's Doc trash: a page that was moved there (the pages that went with it are counted in `pages`). */
export type DocTrashRow = {
  id: string
  title: string
  projectId: string | null
  trashedAt: string
  trashedBy: { id: string; name: string } | null
  pages: number
  canRestore: boolean
  canPurge: boolean
  purgeAt: null
}

export type DocTrashPage = { items: DocTrashRow[]; nextCursor: string | null }

/** The places a page in the trash can be restored to. `top`: the top of the tree is allowed. */
export type DocRestorePlaces = {
  top: boolean
  items: Array<{ id: string; title: string; parentId: string | null }>
  truncated: boolean
}

export type DocRestoreResult = { id: string; restored: string[]; parentId: string | null; pages: number; doc: DocPage }

/** What erasing a page in the trash removes and keeps. */
export type DocPurgePreview = {
  id: string
  title: string
  versions: number
  comments: number
  filesErased: number
  filesKept: number
  trashedBelow: number
  hiddenBelow: boolean
}

/** One entry of History: a Version someone chose to create. */
export type DocVersionSummary = {
  versionNo: number
  title: string
  sourceRevisionNo: number
  createdBy: string
  createdByName: string
  createdAt: string
  /** The saved page equals this Version right now. */
  isCurrent: boolean
}
export type DocVersion = DocVersionSummary & { contentMd: string }

export type DocParticipant = { userId: string; name: string; role: DocAccessRole }

export type DocComment = {
  version: number
  id: string
  pageId: string
  authorId: string
  authorName: string
  bodyMd: string
  createdAt: string
  editedAt: string | null
  attachments?: MessageAttachment[]
}

/** `version` is what an edit names (`expectedVersion`); absent from an older server. */
export type DocTemplate = { id: string; name: string; createdBy: string; version?: number }
/** A template with its content, for the preview before a page is made from it. */
export type DocTemplateDetail = DocTemplate & { contentMd: string }

/** `RECORD` is read only: a page written before Databases were removed may still hold one (it resolves as unavailable). */
export type ReferenceKind = 'TICKET' | 'DOC' | 'RECORD' | 'USER' | 'FILE'
export type ResolvedReference = {
  kind: ReferenceKind
  id: string
  available: boolean
  title?: string
  context?: string
  /** Where a readable Ticket lives (opens its panel). */
  projectId?: string
  /** On readable Tickets. Archived Tickets remain readable. */
  archived?: boolean
  /** On a readable Doc that is in the trash: it opens read-only. */
  trashed?: boolean
  filename?: string
  fileKind?: 'image' | 'video' | 'audio' | 'file'
  mime?: string | null
  byteSize?: number
}

export type MarkdownConversion = {
  markdown: string
  losses: Array<{ kind: string; count: number }>
}

export type TicketReference = {
  sourceKind: 'DOC'
  sourceId: string
  title: string
  context: { projectId?: string | null; parentTitlePath?: string[] }
  updatedAt: string
}

/** One Doc or Ticket that names a Doc (PFI-095). Tickets carry their key. */
export type DocBackrefItem = {
  sourceKind: 'DOC' | 'TICKET'
  sourceId: string
  title: string
  key?: string
  context: { projectId?: string | null; parentTitlePath?: string[] }
  updatedAt: string
}
/** A page of one group: `count` is every source the viewer may read, not only this page. */
export type DocBackrefPage = { items: DocBackrefItem[]; nextCursor: string | null; count: number }

/** One working interval of a day, `HH:MM` in the calendar's zone (`24:00` ends at midnight). */
export type CalendarInterval = Schema<'CalendarInterval'>
export type CalendarHoliday = Schema<'CalendarHoliday'>
export type CalendarWeekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'
export type CalendarWeek = Schema<'CalendarWeek'>
export type CalendarDefinition = { version: 1; week: CalendarWeek; holidays: CalendarHoliday[] }

export type ProjectCalendar = {
  projectId: string
  version: number
  timeZone: string
  definition: CalendarDefinition
  updatedAt: string
}

/** A draft to confirm. Nothing is stored until it is saved. */
export type CalendarSuggestion = { timeZone: string; definition: CalendarDefinition }

export type ProjectCalendarView = {
  /** Null until a calendar has been created on purpose. */
  calendar: ProjectCalendar | null
  suggestion: CalendarSuggestion | null
  canManage: boolean
}

/**
 * A sum in the Sprint's unit (a decimal string; with the unit NONE it counts Tasks). A Task without
 * an estimate adds nothing and is counted in `unestimated`, never as 0; one written in another unit
 * is counted in `otherUnit`.
 */
export type ReportAmount = Schema<'ReportAmount'>

/** Why a Sprint has no figures: it never started, or it started before baselines carried estimates. */
export type ReportUnavailable = 'NO_BASELINE' | 'LEGACY_BASELINE'
export type ReportAvailability = { available: boolean; reason: ReportUnavailable | null }

export type PlanAdherence = {
  /** Start estimates of the planned Tasks that were completed in the Sprint. */
  completedFromPlan: ReportAmount
  /** At most one decimal, for example "37.5"; null when the start plan is 0. */
  percent: string | null
  notApplicable: boolean
}

export type BurndownPoint = {
  at: string
  /** The day in the Sprint's zone that this point closes; null for the point at the start. */
  day: string | null
  remaining: ReportAmount
}

export type ScopeChangeKind = 'ADDED' | 'REMOVED' | 'ESTIMATE_CHANGED'

export type ScopeChange = {
  at: string
  kind: ScopeChangeKind
  ticket: TicketRef
  estimateFrom: string | null
  estimateTo: string | null
  otherUnit: boolean
}

export type ReportReason = 'COUNTED' | 'OPEN' | 'NOT_DONE' | 'REOPENED' | 'CANCELED' | 'REMOVED' | 'DONE_BEFORE'

export type ReportTicket = {
  ticket: TicketRef
  inBaseline: boolean
  addedAt: string | null
  startCategory: WorkflowState['category'] | null
  startEstimate: string | null
  endCategory: WorkflowState['category'] | null
  endEstimate: string | null
  otherUnit: boolean
  outcome: 'DONE' | 'NOT_DONE' | 'CANCELED' | 'REMOVED' | null
  /** Counted in the completed amount. */
  counted: boolean
  reason: ReportReason
}

/**
 * The figures of one Sprint for the person asking. Only Tickets they can see are in any sum, count
 * or list. While the Sprint is ACTIVE the end figures are as of `generatedAt`.
 */
export type SprintReport = {
  sprint: Sprint
  availability: ReportAvailability
  provisional: boolean
  generatedAt: string
  scope: 'VISIBLE_TICKETS'
  startPlan: ReportAmount | null
  completed: ReportAmount | null
  remaining: ReportAmount | null
  adherence: PlanAdherence | null
  burndown: BurndownPoint[]
  changes: ScopeChange[]
  tickets: ReportTicket[]
}

export type VelocityReason = ReportUnavailable | 'DIFFERENT_UNIT' | 'DIFFERENT_POLICY'

export type VelocityEntry = { sprint: Sprint; included: boolean; reason: VelocityReason | null; completed: ReportAmount | null }

export type VelocityReport = {
  /** The unit the included Sprints share; null when none qualifies. */
  unit: EstimateUnit | null
  /** The calculation policy version the included Sprints share. */
  policyVersion?: number | null
  generatedAt: string
  scope: 'VISIBLE_TICKETS'
  sprints: VelocityEntry[]
}

export type StatusDistribution = Schema<'StatusDistribution'>

export type ProjectStatusSummary = Schema<'ProjectStatusSummary'>

/** A Ticket of the Gantt list. `revisionNo` is what a schedule edit must quote. */
export type GanttItem = {
  ticket: TicketRef
  parentId: string | null
  channelId: string | null
  statusCategory: WorkflowState['category']
  assigneeName: string | null
  revisionNo: number
  /** Null means the Ticket is unplanned. `plannedEndAt` is derived from the work calendar. */
  schedule: TicketSchedule | null
  /** The Ticket's own due date (a plain calendar date, no zone), separate from its plan. A server that does not send it leaves this undefined. */
  dueOn?: string | null
}

/** A blocking dependency between two Tickets the viewer can see. */
export type GanttEdge = {
  id: string
  predecessorId: string
  successorId: string
  waived: boolean
  predecessorCategory: WorkflowState['category']
}

export type ProjectSchedule = {
  calendar: { version: number; timeZone: string } | null
  canEdit: boolean
  items: GanttItem[]
  edges: GanttEdge[]
  nextCursor: string | null
}

// ---- Workspace administration ----

export type WorkspaceMember = {
  userId: string
  displayName: string
  email: string
  role: 'OWNER' | 'ADMIN' | 'MEMBER'
  /** `INACTIVE` means removed from the Workspace. */
  state: 'ACTIVE' | 'INACTIVE'
  joinedAt: string
  deactivatedAt: string | null
  /** The account itself is disabled. */
  accountDisabled: boolean
  teams: Array<{ id: string; name: string }>
}

export type InvitationStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'REVOKED'

export type InvitationSummary = {
  id: string
  email: string
  role: string
  status: InvitationStatus
  expiresAt: string
  createdAt: string
  createdBy: string | null
  createdByName: string | null
  acceptedAt: string | null
  revokedAt: string | null
  teamId: string | null
  teamName: string | null
  /** The invited Team's state now; null when the invitation names no Team. */
  teamStatus: 'ACTIVE' | 'ARCHIVED' | 'GONE' | null
  /** The last e-mail delivery of the link; null when none was recorded. It never changes `status`. */
  emailStatus: InvitationEmailStatus | null
  emailAttemptedAt: string | null
  emailError: string | null
}

export type TeamRole = 'MANAGER' | 'MEMBER'
export type TeamMember = Schema<'TeamMember'>

export type AuditRecord = {
  id: string
  occurredAt: string
  actorUserId: string | null
  actorName: string | null
  action: string
  outcome: string
  targetKind: string | null
  targetId: string | null
  targetLabel: string | null
  subjectLabel: string | null
  data: Record<string, unknown>
  /** The MCP client the actor used, when the action came through MCP; null for the web app. */
  via?: string | null
}

export type AuditPage = { items: AuditRecord[]; nextCursor: string | null }

export type TrashedTicket = {
  id: string
  key: string
  title: string
  hierarchyKind: string
  trashedAt: string
  trashedBy: string | null
  trashedByName: string | null
  /** Also archived: a restore brings it back archived. */
  archived: boolean
  /** When the automatic purge takes it; null when the automatic purge is off. */
  purgeAt?: string | null
  /** While the Project is archived, or children or dependencies keep it from being purged, automatically or by hand. */
  purgeBlocked?: 'project_archived' | 'children' | 'dependencies' | null
  /** The Ticket's Project, for the Workspace list that holds Tickets of several Projects. */
  projectId?: string | null
  projectName?: string | null
}

export type ArchivedTicket = {
  id: string
  key: string
  title: string
  hierarchyKind: string
  archivedAt: string
  archivedBy: string | null
  archivedByName: string | null
  /** Also in the trash: restore it from there before unarchiving. */
  trashed: boolean
  /** The Ticket's Project, for the Workspace list that holds Tickets of several Projects. */
  projectId?: string | null
  projectName?: string | null
}

/**
 * One page of a Project's archive. `total` counts every archived Ticket the reader may see, `matched` those that match the
 * search and kind; neither depends on the pages read. `nextCursor` continues with the same sort, null on the last page.
 */
export type ArchivePage = { items: ArchivedTicket[]; nextCursor: string | null; matched: number; total: number }

/** One page of a Project's trash: `total` is the whole trash, `matched` what matches the search and the archived filter. */
export type TrashPage = { items: TrashedTicket[]; nextCursor: string | null; matched: number; total: number }

export type ArchiveSort = 'recent' | 'oldest' | 'key'
export type TrashSort = 'recent' | 'purge' | 'key'

/** When the finished work of a completed Sprint is archived, if that was scheduled for later. */
export type SprintArchiveSchedule = Schema<'SprintArchiveSchedule'>

/** What to archive when a Sprint is completed. `AT` carries a future instant. */
export type SprintArchiveChoice = { mode: 'NONE' } | { mode: 'IMMEDIATE' } | { mode: 'AT'; at: string }

/** A Project that would be left without its last active direct admin, or without any admin, if the person left. */
export type ProjectImpact = Schema<'ProjectImpact'>
/** A private channel that would be left without an active manager if the person left. */
export type ChannelImpact = Schema<'ChannelImpact'>
export type OffboardingImpact = Schema<'OffboardingImpact'>
export type FormerAdmin = Schema<'FormerAdmin'>
/** A Project nobody who can act administers; a Workspace owner or admin may name an admin for it. */
export type ProjectWithoutAdmin = Schema<'ProjectWithoutAdmin'>
export type AdminRecovery = Schema<'AdminRecovery'>
export type FormerManager = Schema<'FormerManager'>
/** A private channel nobody who can act manages; a Workspace owner or admin may name a manager for it. */
export type ChannelWithoutManager = Schema<'ChannelWithoutManager'>
export type ManagerRecovery = Schema<'ManagerRecovery'>
/** A Doc page nobody manages (title, creator and times only); a Workspace owner or admin may name a manager for it. */
export type DocWithoutManager = Schema<'DocWithoutManager'>
/** A private channel of a Project as its admin sees it, readable or not: names and counts, never messages. */
export type ManagedChannel = Schema<'ManagedChannel'>

/** What a copy carries besides title and text. */
export type CopyInclude = { priority: boolean; ticketType: boolean; labels: boolean; assignee: boolean; estimate: boolean; schedule: boolean; attachments: boolean }
export type CopyExcluded = { field: string; reason: string; detail?: string }
export type CopyTicketResult = { ticket: Ticket; excluded: CopyExcluded[]; source: TicketRef }

export type MoveTicketInput = {
  targetProjectId: string
  expectedRevision: number
  hierarchyMode?: 'SUBTREE' | 'DETACH'
  statusMap?: Record<string, string>
  typeMap?: Record<string, string | null>
  labelMap?: Record<string, string | null>
  estimate?: 'CLEAR' | 'KEEP_VALUE'
  assignee?: 'CLEAR'
  acknowledgeLoss?: boolean
  dryRun?: boolean
}
export type MoveNeed = { kind: 'status' | 'type' | 'label' | 'estimate' | 'assignee'; sourceId: string | null; name: string; options: { id: string | null; name: string }[]; suggested: string | null; ticketKeys?: string[] }
export type MoveLoss = { kind: 'sprint' | 'milestone' | 'pin'; ticketKey: string; name: string | null }
export type MoveTicketResult = {
  dryRun: boolean
  sourceProjectId: string
  targetProjectId: string
  tickets: { id: string; oldKey: string; newKey: string; title: string }[]
  needs: MoveNeed[]
  loss: MoveLoss[]
  notes: string[]
  ticket: Ticket | null
}

export type TicketWatcher = { userId: string; displayName: string; mode: 'AUTO' | 'EXPLICIT' }
export type TicketWatchers = { ticketId: string; watchers: TicketWatcher[]; myMode: 'AUTO' | 'EXPLICIT' | 'OPT_OUT' | 'NONE'; canManage: boolean }

export type TicketFieldGroupKey = 'basic' | 'stakeholders' | 'planning' | 'record'
export type TicketFieldSetting = { key: string; visible: boolean; locked: boolean }
export type TicketFieldGroup = { key: TicketFieldGroupKey; fields: TicketFieldSetting[] }
export type TicketFieldSettings = { version: number; groups: TicketFieldGroup[] }

/** What I did with a page: opened, edited or commented. */
export type DocRecentKind = 'VIEWED' | 'EDITED' | 'COMMENTED'
export type DocRecentItem = {
  docId: string
  title: string
  projectId: string | null
  projectName: string | null
  path: Array<{ id: string; title: string }>
  pathTruncated: boolean
  lastAt: string
  kinds: Array<{ kind: DocRecentKind; at: string }>
}
export type DocActivityKind = 'CREATED' | 'EDITED' | 'COMMENTED' | 'VERSION'
export type DocActivityItem = {
  kind: DocActivityKind
  docId: string
  title: string
  projectId: string | null
  projectName: string | null
  actorId: string | null
  actorName: string | null
  at: string
  firstAt: string
  count: number
  detail: { commentId?: string; versionNo?: number } | null
}
export type DocFeedPage<T> = { items: T[]; nextCursor: string | null }

/** What a visit can be of (PFI-149). */
export type RecentVisitKind = 'TICKET' | 'DOC' | 'CONVERSATION' | 'PROJECT'
/** One thing the person opened lately, as it is now: only what they may still open is listed. */
export type RecentVisit = {
  kind: RecentVisitKind
  targetId: string
  /** A Ticket: its key and title. A Doc, Project or channel: its name. A direct message: the other people (empty for one with nobody else). */
  title: string
  projectId: string | null
  projectName: string | null
  conversationKind: 'CHANNEL' | 'DM' | null
  archived: boolean
  lastVisitedAt: string
}
export type RecentVisitPage = { items: RecentVisit[]; nextCursor: string | null }
export type RecentVisitRetention = 7 | 30 | 90
export type RecentVisitSettings = { enabled: boolean; retentionDays: RecentVisitRetention; count: number; maxCount: number }
export type DocHomeProject = {
  projectId: string
  name: string
  docCount: number
  latest: { docId: string; title: string; at: string } | null
  keyDocs: Array<{ pinId: string; docId: string; title: string }>
}
export type DocHome = { projects: DocHomeProject[]; unassigned: { docCount: number; latest: { docId: string; title: string; at: string } | null } | null }
/** What a move does or would do. */
export type DocMovePlan = { pages: number; fromProjectId: string | null; toProjectId: string | null; changesProject: boolean; newParentId: string | null }
export type DocMovePreview = { ok: true; plan: DocMovePlan } | { ok: false; code: string; message: string }

/** A page whose Project differs from its parent's (a tree made before a tree was kept to one Project). */
export type DocProjectConflict = {
  id: string
  title: string
  projectId: string | null
  parentId: string
  parentTitle: string
  parentProjectId: string | null
  subtreeSize: number
  canAdopt: boolean
}

export type AutomationRuleSummary = Schema<'AutomationRuleSummary'>
export type AutomationApprovalInfo = Schema<'AutomationApprovalInfo'>
export type AutomationScope = Schema<'AutomationScope'>
export type AutomationVersionInfo = Schema<'AutomationVersionInfo'>
export type AutomationDefinition = Schema<'AutomationDefinition'>
export type AutomationRuleDetail = Schema<'AutomationRuleDetail'>
export type AutomationProblem = Schema<'AutomationProblem'>
export type AutomationValidation = Schema<'AutomationValidation'>
export type CreateAutomationRuleRequest = Schema<'CreateAutomationRuleRequest'>
export type UpdateAutomationRuleRequest = Schema<'UpdateAutomationRuleRequest'>
export type AutomationManualRule = Schema<'AutomationManualRule'>
export type AutomationManualRuns = Schema<'AutomationManualRuns'>
export type RunAutomationRuleRequest = Schema<'RunAutomationRuleRequest'>
export type AutomationRunsAccepted = Schema<'AutomationRunsAccepted'>
export type AutomationRunSummary = Schema<'AutomationRunSummary'>
export type AutomationRunStep = Schema<'AutomationRunStep'>
export type AutomationRunDetail = Schema<'AutomationRunDetail'>
export type AutomationRunList = Schema<'AutomationRunList'>
export type AutomationPreview = Schema<'AutomationPreview'>
export type AutomationExampleEvent = Schema<'AutomationExampleEvent'>
export type AutomationPreviewAction = Schema<'AutomationPreviewAction'>
export type AutomationTemplate = Schema<'AutomationTemplate'>
export type AutomationTemplates = Schema<'AutomationTemplates'>
export type AutomationOwnerCandidate = Schema<'AutomationOwnerCandidate'>
export type CreateFromTemplateRequest = Schema<'CreateFromTemplateRequest'>
