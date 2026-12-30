//! JSON contracts for the chat slice. No database types.

mod frames;
pub use frames::ServerFrame;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub id: Uuid,
    pub email: String,
    pub display_name: String,
    pub locale: Option<String>,
    pub time_zone: Option<String>,
    pub email_verified_at: Option<DateTime<Utc>>,
    /// Optional title shown on the profile card. Empty is stored as absent.
    #[serde(default)]
    pub job_title: Option<String>,
    /// Short status glyph. Absent, and cleared, once `status_clear_at` is in the past.
    #[serde(default)]
    pub status_emoji: Option<String>,
    #[serde(default)]
    pub status_text: Option<String>,
    #[serde(default)]
    pub status_clear_at: Option<DateTime<Utc>>,
    /// Whether this account has a profile photo. The bytes are a separate request.
    #[serde(default)]
    pub has_avatar: bool,
    /// The version of the profile photo: it grows with every upload and removal. A page adds it to the photo's address.
    #[serde(default)]
    pub avatar_revision: i64,
}

/// What `PUT /v1/me/locale` returns: the choice that was saved and the language it makes e-mail and push use.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeLocale {
    pub locale: String,
    pub notification_locale: String,
}

/// What `GET /v1/me` returns: the person, and the version of their access (PFI-137). The client keeps the version and
/// compares it with the one `user.ready` carries; equal means nothing that decides what they may read changed between.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    #[serde(flatten)]
    pub user: User,
    /// Opaque; compare for equality only.
    pub access_version: String,
    /// The language e-mail and push are written in: `locale`, or the server's default when the person chose none.
    pub notification_locale: String,
    /// The web session that asks. Only a session cookie has one; a sign-out that could not reach the server names it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<uuid::Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub api_version: String,
    pub features: Vec<String>,
    pub limits: ServerLimits,
    /// The address an AI app connects to; only when the MCP gateway is on (PFI-229).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerLimits {
    pub message_body_max_bytes: Option<i64>,
    pub file_max_bytes: Option<i64>,
    pub session_ttl_seconds: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub id: Uuid,
    pub name: String,
    pub time_zone: String,
    pub role: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub email: String,
    pub role: String,
    pub expires_at: DateTime<Utc>,
    /// The secret of the invitation link (`/invite/<token>`). It is in the answer that creates or
    /// re-issues the invitation and nowhere else: only its hash is stored. A replay of a retried
    /// request (same `Idempotency-Key`) has none: the secret is not kept, so it cannot be given again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_token: Option<String>,
    /// The link to hand to the invited person: the configured service address (`PENFII_PUBLIC_URL`)
    /// plus `/invite/<token>`, whatever address the inviting person is connected through. Absent when
    /// the address cannot give one (`link_problem`) or when this answer replays an earlier request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invite_link: Option<String>,
    /// Why there is no `invite_link`: `public_url_not_set`, `public_url_invalid`, `public_url_loopback`,
    /// `public_url_insecure_http`, or `link_not_recoverable` (a replay: re-issue the invitation for a new link).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_problem: Option<String>,
    /// The Team the new member is meant to join, if any (resolved when the invitation is accepted).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_id: Option<Uuid>,
    /// True when this answer is for a re-issued invitation (a new link and expiry for an open one).
    /// Inviting an address that already has a valid open invitation is refused (`invitation_open`),
    /// so that an earlier link is never replaced by accident.
    pub reissued: bool,
    /// The e-mail delivery of the link, separate from the invitation itself: `NOT_CONFIGURED` (the
    /// server sends no e-mail; copy the link), `SENT` or `FAILED`.
    pub email_status: String,
    /// Why a `FAILED` delivery failed, in a fixed short phrase.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptInvitationResponse {
    pub user: User,
    pub workspace_id: Uuid,
    /// What became of the invitation's Team step; absent when the invitation named no Team.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team: Option<InvitationTeamOutcome>,
}

/// The outcome of an invitation's Team step. `status` is `JOINED`, `ARCHIVED`, `GONE`, `ALREADY_MEMBER`
/// (the person was already an active member of the Workspace) or `SELF_PROMOTION` (the inviter accepted
/// their own invitation into a Team that would make them a Project admin); all but `JOINED` mean the
/// person joined the Workspace only.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationTeamOutcome {
    pub team_id: Option<Uuid>,
    pub team_name: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Team {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub name: String,
    pub archived_at: Option<DateTime<Utc>>,
    /// Optional plain text; empty is null.
    pub description: Option<String>,
    /// The department this team is shown under. Empty means the team is not placed. A department grants no access.
    pub department_id: Option<Uuid>,
}

/// A display-only branch of the organization tree. Membership and project access are unchanged by it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Department {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub name: String,
    pub position: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub name: String,
    /// Fixed Ticket Key prefix, upper case, for example `PFI`.
    pub ticket_prefix: String,
    pub estimate_unit: String,
    /// Set while the Project is archived: out of the default lists, read-only, every link still opens.
    pub archived_at: Option<DateTime<Utc>>,
    /// Who archived it (a Workspace member's id; read the name from the member list). `None` when it is not archived.
    #[serde(default)]
    pub archived_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub team_ids: Vec<Uuid>,
    /// Whether the person asking takes part in the Project. Every Workspace member sees the Project in the
    /// list; only participants can open it.
    #[serde(default)]
    pub participating: bool,
    /// Whether the person asking manages the Project (is a Project admin): settings, workflow, trash, channels.
    #[serde(default)]
    pub can_manage: bool,
    /// Whether the person asking may create and edit Tickets in the Project (Project editor or admin). A viewer
    /// takes part and reads, but is refused when creating, so a picker of Projects for a new Ticket leaves it out.
    #[serde(default)]
    pub can_edit: bool,
    /// Up to three contactable Project admins to ask about taking part, for a Project the person does not take part in
    /// and that has any (PFI-171). Display name and avatar only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub join_contacts: Option<ProjectJoinContacts>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowState {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub category: String,
    pub position: i32,
    pub is_initial: bool,
    /// Warning-only limit on the Tickets a viewer sees in this State.
    #[serde(default)]
    pub wip_limit: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketLabel {
    pub id: Uuid,
    pub name: String,
    pub color: Option<String>,
    /// The label group the label is in; absent for a label in no group (PFI-169).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<Uuid>,
}

/// A group of a Project's labels (PFI-169). `selection` is `MULTIPLE` (any number of its labels on a Ticket) or
/// `SINGLE` (a live Ticket carries at most one of them). Groups are listed in their order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelGroup {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub selection: String,
    pub position: i32,
    pub version: i64,
}

/// A set of defaults a new Ticket of one Project may start from (PFI-150). Every value is optional; a blank one fills
/// nothing. A template and the Tickets made with it are not linked.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketTemplate {
    pub id: Uuid,
    pub project_id: Uuid,
    /// 1 to 80 characters; unique in the Project ignoring case.
    pub name: String,
    /// One line that says what the template is for (at most 200 characters); empty when none.
    pub summary: String,
    /// The title to start from; empty fills nothing.
    pub title: String,
    /// Markdown (`CONTRACT.md` section 5); empty fills nothing. References the reader cannot read are hidden.
    pub description_md: String,
    pub type_id: Option<Uuid>,
    pub priority: Option<String>,
    pub assignee_id: Option<Uuid>,
    pub label_ids: Vec<Uuid>,
    /// A decimal string in the Project's estimate unit; only a Task takes it.
    pub estimate: Option<String>,
    /// The template the create form applies on opening; at most one per Project.
    pub is_default: bool,
    pub version: i64,
    pub created_by: Uuid,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// The values the reader cannot apply now and why, without anything private about other people.
    #[serde(default)]
    pub unavailable: Vec<TicketTemplateProblem>,
}

/// A value of a template that cannot be applied to a new Ticket now (PFI-150): `code` is `type_unavailable`,
/// `assignee_unavailable`, `labels_unavailable`, `label_group_single` or `estimate_unavailable`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketTemplateProblem {
    /// `typeId`, `assigneeId`, `labelIds` or `estimate`.
    pub field: String,
    pub code: String,
    /// The labels that are no longer usable (`labels_unavailable`), or all the labels of the group that now takes
    /// one (`label_group_single`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub label_ids: Vec<Uuid>,
    /// The name of the single-selection group (`label_group_single`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub channel_id: Option<Uuid>,
    /// Display Key such as `PFI-001`. `id` stays the internal identifier.
    #[serde(alias = "publicKey")]
    pub key: String,
    pub title: String,
    /// Markdown (`CONTRACT.md` section 5).
    pub description_md: String,
    pub hierarchy_kind: String,
    pub parent_id: Option<Uuid>,
    pub status_id: Uuid,
    pub assignee_id: Option<Uuid>,
    pub assignee_name: Option<String>,
    /// Who created the Ticket (recorded by the server, never edited).
    #[serde(default)]
    pub creator_id: Option<Uuid>,
    #[serde(default)]
    pub creator_name: Option<String>,
    /// Who asked for the work: the creator until someone with edit rights changes it. Information only.
    #[serde(default)]
    pub requester_id: Option<Uuid>,
    #[serde(default)]
    pub requester_name: Option<String>,
    pub labels: Vec<TicketLabel>,
    pub priority: Option<String>,
    pub due_on: Option<chrono::NaiveDate>,
    #[serde(default)]
    pub ticket_type: Option<TicketType>,
    #[serde(default)]
    pub parent: Option<TicketRef>,
    #[serde(default)]
    pub child_summary: ChildSummary,
    #[serde(default)]
    pub dependencies: DependencySummary,
    /// Current Sprint. A Subtask shows its parent Task's Sprint.
    #[serde(default)]
    pub sprint: Option<SprintRef>,
    #[serde(default)]
    pub milestones: Vec<MilestoneRef>,
    /// When the Ticket was last moved to the top of the shared order by hand, if ever.
    #[serde(default)]
    pub moved_to_top_at: Option<DateTime<Utc>>,
    /// Task estimate; absent means unestimated.
    #[serde(default)]
    pub estimate: Option<TicketEstimate>,
    /// Planned schedule; absent means no schedule.
    #[serde(default)]
    pub schedule: Option<TicketSchedule>,
    pub revision_no: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Set while the Ticket is archived: kept for the record, read-only, out of the default lists.
    #[serde(default)]
    pub archived_at: Option<DateTime<Utc>>,
    /// The chat message the Ticket was made from. Only in the single Ticket read, and only for someone who
    /// can read that message; absent otherwise (no hint that there is one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<TicketOrigin>,
    /// The Ticket this one was copied from. Only in the single Ticket read, and only for someone who can read
    /// that Ticket now; absent otherwise (no hint that there is one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copied_from: Option<TicketRef>,
}

/// Where a Ticket made from chat came from: the message (a reply keeps its own id) and its thread.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketOrigin {
    pub message_id: Uuid,
    pub conversation_id: Uuid,
    pub thread_root_id: Option<Uuid>,
}

/// A Task estimate. `value` is a decimal string with at most two decimals (`"5"`, `"0.5"`) so a sum
/// never goes through a float. `unit` is the Project unit it was written in (`POINTS` or `HOURS`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketEstimate {
    pub value: String,
    pub unit: String,
}

/// A planned schedule in working minutes. The planned end is never stored: `planned_end_at` is
/// derived from the Project's current calendar whenever a Ticket is returned, alone or in a list
/// (a board, My Work, children). It is null without a start, without a duration (unless the
/// schedule is a milestone), when the Project has no calendar, or beyond the calendar's horizon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketSchedule {
    pub planned_start_at: Option<DateTime<Utc>>,
    pub duration_minutes: Option<i64>,
    /// A schedule node of duration 0. It is not a Project Milestone.
    #[serde(default)]
    pub is_schedule_milestone: bool,
    #[serde(default)]
    pub planned_end_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketType {
    pub id: Uuid,
    pub name: String,
    pub color: Option<String>,
}

/// Minimal reference to a related Ticket (for example a parent) that a viewer may see.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketRef {
    pub id: Uuid,
    #[serde(alias = "publicKey")]
    pub key: String,
    pub title: String,
    pub hierarchy_kind: String,
}

/// Counts of the direct children the viewer can see. Hidden children are never counted.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildSummary {
    pub total: i64,
    pub done: i64,
    pub canceled: i64,
}

/// Dependency counts the viewer can see. A blocker the viewer cannot see is never counted.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencySummary {
    /// Predecessors that are not DONE yet.
    pub open_blockers: i64,
    pub blocked_by: i64,
    pub blocks: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintRef {
    pub id: Uuid,
    pub name: String,
    pub state: String,
    /// True when a Subtask follows its parent Task's Sprint.
    pub inherited: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MilestoneRef {
    pub id: Uuid,
    pub name: String,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMember {
    pub user_id: Uuid,
    pub display_name: String,
}

/// A Ticket as the web Board and table list it: every field of `Ticket` but `description`. A description can be
/// long and no card or row shows it, so the list leaves it out; the Ticket itself (`GET /v1/tickets/{id}`) has
/// it. A missing description here never means an empty one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardTicket {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub channel_id: Option<Uuid>,
    pub key: String,
    pub title: String,
    pub hierarchy_kind: String,
    pub parent_id: Option<Uuid>,
    pub status_id: Uuid,
    pub assignee_id: Option<Uuid>,
    pub assignee_name: Option<String>,
    #[serde(default)]
    pub creator_id: Option<Uuid>,
    #[serde(default)]
    pub creator_name: Option<String>,
    #[serde(default)]
    pub requester_id: Option<Uuid>,
    #[serde(default)]
    pub requester_name: Option<String>,
    pub labels: Vec<TicketLabel>,
    pub priority: Option<String>,
    pub due_on: Option<chrono::NaiveDate>,
    #[serde(default)]
    pub ticket_type: Option<TicketType>,
    #[serde(default)]
    pub parent: Option<TicketRef>,
    #[serde(default)]
    pub child_summary: ChildSummary,
    #[serde(default)]
    pub dependencies: DependencySummary,
    #[serde(default)]
    pub sprint: Option<SprintRef>,
    #[serde(default)]
    pub milestones: Vec<MilestoneRef>,
    #[serde(default)]
    pub moved_to_top_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub estimate: Option<TicketEstimate>,
    #[serde(default)]
    pub schedule: Option<TicketSchedule>,
    pub revision_no: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub archived_at: Option<DateTime<Utc>>,
}

impl From<Ticket> for BoardTicket {
    fn from(ticket: Ticket) -> Self {
        BoardTicket {
            id: ticket.id,
            workspace_id: ticket.workspace_id,
            project_id: ticket.project_id,
            channel_id: ticket.channel_id,
            key: ticket.key,
            title: ticket.title,
            hierarchy_kind: ticket.hierarchy_kind,
            parent_id: ticket.parent_id,
            status_id: ticket.status_id,
            assignee_id: ticket.assignee_id,
            assignee_name: ticket.assignee_name,
            creator_id: ticket.creator_id,
            creator_name: ticket.creator_name,
            requester_id: ticket.requester_id,
            requester_name: ticket.requester_name,
            labels: ticket.labels,
            priority: ticket.priority,
            due_on: ticket.due_on,
            ticket_type: ticket.ticket_type,
            parent: ticket.parent,
            child_summary: ticket.child_summary,
            dependencies: ticket.dependencies,
            sprint: ticket.sprint,
            milestones: ticket.milestones,
            moved_to_top_at: ticket.moved_to_top_at,
            estimate: ticket.estimate,
            schedule: ticket.schedule,
            revision_no: ticket.revision_no,
            created_at: ticket.created_at,
            updated_at: ticket.updated_at,
            archived_at: ticket.archived_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardColumn {
    pub id: Uuid,
    pub name: String,
    pub category: String,
    pub position: i32,
    pub state_id: Uuid,
    /// Workflow states shown in this column. A column may map to several states.
    pub state_ids: Vec<Uuid>,
    /// Tickets this viewer can see in the column, before any View filter. Warning-only WIP uses it.
    #[serde(default)]
    pub ticket_count: i64,
    #[serde(default)]
    pub wip_limit: Option<i32>,
    pub tickets: Vec<BoardTicket>,
    /// Mirror placements in this column that this viewer may see. They are not tickets: `ticket_count`, `wip_limit` and
    /// every aggregate count real tickets only.
    #[serde(default)]
    pub mirror_count: i64,
    #[serde(default)]
    pub mirrors: Vec<MirrorCard>,
}

/// One Ticket's card as the Board lists it now.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardCard {
    pub id: Uuid,
    /// `None`: the Board has no such card for this viewer (not there, archived, trashed, or not theirs to see).
    pub ticket: Option<BoardTicket>,
    /// The card just above it in its column, `None` for the first one.
    pub after_id: Option<Uuid>,
}

/// The cards of some Tickets of a Project's Board, in Board order with the absent ones last.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardCards {
    pub project_id: Uuid,
    pub workflow_version: i64,
    pub cards: Vec<BoardCard>,
}

/// A Project and its name, as a Mirror shows where a Ticket belongs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorProject {
    pub id: Uuid,
    pub name: String,
    pub prefix: String,
}

/// A workflow state as a Mirror shows it: the placement's column, or the source's real status.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorStatus {
    pub id: Uuid,
    pub name: String,
    pub category: String,
}

/// One Mirror card on a Board: the source Ticket as this viewer reads it, shown in another Project's column.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorCard {
    pub mirror_id: Uuid,
    /// The source Ticket (its own project, status, key), never a copy.
    pub ticket: BoardTicket,
    pub source_project: MirrorProject,
    pub source_status: MirrorStatus,
    /// The column of this Board the card sits in.
    pub placement_status_id: Uuid,
    pub sort_key: String,
    pub version: i64,
    pub can_place: bool,
    pub can_remove: bool,
}

/// One placement of a Ticket, as its detail lists it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketMirror {
    pub id: Uuid,
    pub project: MirrorProject,
    pub status: MirrorStatus,
    pub version: i64,
    pub can_place: bool,
    pub can_remove: bool,
    /// The source is archived: the placement is kept and shown again when the Ticket is unarchived.
    pub source_archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBoard {
    pub project_id: Uuid,
    /// The newest number of the Project's Ticket changes, read in one snapshot with the cards.
    #[serde(default)]
    pub change_seq: i64,
    pub workflow_version: i64,
    /// The Project's estimate unit (`NONE`, `POINTS` or `HOURS`); Task estimates are written in it.
    #[serde(default)]
    pub estimate_unit: String,
    pub can_edit: bool,
    pub can_manage_workflow: bool,
    pub states: Vec<WorkflowState>,
    pub columns: Vec<BoardColumn>,
}

/// One changed field, expressed with values a person can read.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldChange {
    pub field: String,
    pub from: serde_json::Value,
    pub to: serde_json::Value,
}

/// A revision in the History list. The full snapshot stays on the server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionSummary {
    pub revision_no: i64,
    pub actor_user_id: Option<Uuid>,
    pub actor_name: Option<String>,
    pub recorded_at: DateTime<Utc>,
    pub changed_fields: Vec<String>,
    pub restore_source_revision_no: Option<i64>,
    /// Name of the MCP client that made this revision for the person, when one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionPage {
    pub items: Vec<RevisionSummary>,
    pub next_before: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorableField {
    pub field: String,
    pub applicable: bool,
    /// Why the field cannot be restored now. Absent when applicable.
    pub reason: Option<String>,
}

/// One revision compared with the previous revision and with the current Ticket.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionDetail {
    pub revision_no: i64,
    pub current_revision_no: i64,
    pub actor_user_id: Option<Uuid>,
    pub actor_name: Option<String>,
    pub recorded_at: DateTime<Utc>,
    pub restore_source_revision_no: Option<i64>,
    pub changes_from_previous: Vec<FieldChange>,
    pub changes_to_current: Vec<FieldChange>,
    pub restorable: Vec<RestorableField>,
    /// Name of the MCP client that made this revision for the person, when one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    /// The Ticket as this revision stored it, when asked for (`include=snapshot`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<RevisionSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NamedRef {
    /// Absent for a state, type or label of a Project this person may not read: the name is all they are told.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    pub name: Option<String>,
}

/// A parent the person cannot read is told as `hidden`, with neither its id nor its key.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotParent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

/// The stored fields of one revision, with the names of that time. Comments, attachments, dependencies, Sprints and
/// Milestones are not part of a revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionSnapshot {
    pub title: String,
    /// As this person may read it.
    pub description_md: String,
    pub status: Option<NamedRef>,
    #[serde(rename = "type")]
    pub ticket_type: Option<NamedRef>,
    pub priority: Option<String>,
    pub assignee: Option<NamedRef>,
    /// Left out of revisions from before the requester was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester: Option<NamedRef>,
    pub due_on: Option<String>,
    pub labels: Vec<NamedRef>,
    pub parent: Option<SnapshotParent>,
    pub estimate: Option<TicketEstimate>,
    pub schedule: Option<SnapshotSchedule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotSchedule {
    pub planned_start_at: Option<DateTime<Utc>>,
    pub duration_minutes: Option<i64>,
    pub is_schedule_milestone: bool,
}

/// What a restore did with the fields that were asked for.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RestoreOutcome {
    pub applied: Vec<String>,
    pub skipped: Vec<SkippedField>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkippedField {
    pub field: String,
    pub reason: String,
}

/// The Ticket after a restore, and what the restore did. The `restore` part is absent only from the replay of a
/// request answered by an earlier release.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoredTicket {
    #[serde(flatten)]
    pub ticket: Ticket,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore: Option<RestoreOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketActivity {
    pub id: Uuid,
    pub ticket_id: Uuid,
    pub revision_no: Option<i64>,
    pub activity_kind: String,
    pub actor_user_id: Option<Uuid>,
    pub actor_name: Option<String>,
    pub data: serde_json::Value,
    /// Name of the MCP client that did this on the person's behalf, when one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
    pub changes: Vec<FieldChange>,
    pub occurred_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityPage {
    pub items: Vec<TicketActivity>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketComment {
    pub version: i64,
    pub id: Uuid,
    pub ticket_id: Uuid,
    pub author_id: Uuid,
    pub author_name: Option<String>,
    pub body_md: String,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub attachments: Vec<TicketAttachment>,
    /// What the requester may do with it: only its author edits; the author, a Project admin and a
    /// MANAGER of the Ticket's channel delete. Neither while the Ticket is archived or trashed.
    #[serde(default)]
    pub can_edit: bool,
    #[serde(default)]
    pub can_delete: bool,
}

/// A file attached to a Ticket's body (`commentId` absent) or to one of its comments.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketAttachment {
    pub id: Uuid,
    pub ticket_id: Uuid,
    pub comment_id: Option<Uuid>,
    pub file_id: Uuid,
    pub filename: String,
    pub byte_size: i64,
    pub mime: Option<String>,
    pub state: String,
    pub attached_by: Uuid,
    pub attached_at: DateTime<Utc>,
}

/// `PATCH /v1/channels/{id}/members/{user_id}`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetChannelMemberRoleRequest {
    pub role: String,
}

/// One person of a channel. `role` is `MANAGER` or `MEMBER`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelMember {
    pub user_id: Uuid,
    pub display_name: String,
    pub role: String,
    pub joined_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub name: String,
    pub description: Option<String>,
    pub topic: Option<String>,
    pub visibility: String,
    pub team_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub allow_member_invites: bool,
    /// Set while the channel is archived: read-only, listed under the archived channels, every link still opens.
    pub archived_at: Option<DateTime<Utc>>,
    /// Who archived it. `None` when it is not archived.
    #[serde(default)]
    pub archived_by: Option<Uuid>,
    pub role: Option<String>,
    /// Root messages the caller has not read. Zero when the caller is not a member.
    #[serde(default)]
    pub unread_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectMessage {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub user_ids: Vec<Uuid>,
    pub created_at: DateTime<Utc>,
    pub last_message_seq: i64,
    pub last_change_seq: i64,
    /// Other members, for the sidebar. Empty on a create response; the space query fills it.
    #[serde(default)]
    pub peers: Vec<ConversationPeer>,
    #[serde(default)]
    pub last_message_preview: Option<String>,
    #[serde(default)]
    pub last_message_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub unread_count: i64,
}

/// Which conversations to count again.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationCountsRequest {
    pub conversation_ids: Vec<Uuid>,
}

/// One conversation as the Space listing shows it now: absolute values, not changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCount {
    pub conversation_id: Uuid,
    pub unread_count: i64,
    /// Direct messages only; null with no message to show, which clears what a screen had.
    pub last_message_preview: Option<String>,
    pub last_message_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationCounts {
    pub items: Vec<ConversationCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationPeer {
    pub id: Uuid,
    pub display_name: String,
    pub username: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Space {
    pub teams: Vec<Team>,
    pub projects: Vec<Project>,
    pub channels: Vec<Channel>,
    pub dms: Vec<DirectMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadState {
    pub generation: i64,
    pub read_through_seq: i64,
    pub manual_unread_from_seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub kind: String,
    pub last_message_seq: i64,
    pub last_change_seq: i64,
    pub replay_floor_seq: i64,
    pub created_at: DateTime<Utc>,
    pub channel: Option<Channel>,
    pub member_ids: Vec<Uuid>,
    pub read: ReadState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub emoji: String,
    pub user_ids: Vec<Uuid>,
}

fn default_author_kind() -> String {
    "HUMAN".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub stream_seq: i64,
    pub author_id: Uuid,
    #[serde(default)]
    pub author_display_name: String,
    /// `HUMAN` for a person, `INTEGRATION` for an incoming-webhook actor.
    #[serde(default = "default_author_kind")]
    pub author_kind: String,
    pub thread_root_id: Option<Uuid>,
    pub reply_to_id: Option<Uuid>,
    pub version: i64,
    /// Markdown, exactly as stored for this reader (`null` once the message is deleted).
    pub body_md: Option<String>,
    pub deleted: bool,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
    /// Replies whose thread root is this message. Zero on replies themselves.
    #[serde(default)]
    pub reply_count: i64,
    /// When the newest of those replies was written; `null` when there is none.
    #[serde(default)]
    pub last_reply_at: Option<DateTime<Utc>>,
    pub reactions: Vec<Reaction>,
    #[serde(default)]
    pub attachments: Vec<MessageAttachment>,
}

/// What `@` offers besides people: readable live Tickets and Docs, each kind bounded. `more*` says only whether
/// more readable items match, never how many.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceCandidates {
    pub tickets: Vec<ReferenceCandidate>,
    pub more_tickets: bool,
    pub docs: Vec<ReferenceCandidate>,
    pub more_docs: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceCandidate {
    /// `TICKET` or `DOC`.
    pub kind: String,
    pub id: Uuid,
    pub title: String,
    /// A Ticket's key (`PEN-12`).
    pub key: Option<String>,
    /// A Ticket's Project; a Doc's place: its Project when the reader may open it, else its readable parent page.
    pub context: Option<String>,
    /// A Ticket's workflow status name.
    pub status: Option<String>,
    /// A Doc shared only with chosen people.
    pub restricted: bool,
    /// When a Doc last changed, to tell same-titled Docs apart (none for a Ticket).
    pub updated_at: Option<chrono::DateTime<chrono::Utc>>,
}

/// A Ticket that can be added as a child of an Epic or a Task now (PFI-168).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildCandidate {
    pub id: Uuid,
    pub key: String,
    pub title: String,
    /// `TASK` under an Epic, `SUBTASK` under a Task.
    pub hierarchy_kind: String,
    pub status_name: String,
    /// `NOT_STARTED`, `IN_PROGRESS`, `DONE` or `CANCELED`.
    pub status_category: String,
    /// The Ticket it is a child of now, when it has one the reader may open. Adding it moves it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current_parent: Option<ChildCandidateParent>,
    /// A Subtask that moves to a Task in another Sprint (or none): the names before and after.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sprint_change: Option<SprintChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildCandidateParent {
    pub id: Uuid,
    pub key: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintChange {
    /// The Sprint name now; none when the Ticket is in no Sprint.
    pub from: Option<String>,
    /// The Sprint name after the move; none when the new parent is in no Sprint.
    pub to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildCandidates {
    pub items: Vec<ChildCandidate>,
    /// Another candidate exists beyond `items` (narrow the query).
    pub has_more: bool,
}

/// Where a message sits in its conversation, for opening it in place.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageLocation {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    /// The thread root, when the message is a reply.
    pub thread_root_id: Option<Uuid>,
    pub stream_seq: i64,
    /// The position on the conversation's root timeline: the message's own, or its thread root's.
    pub root_stream_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateWebhookRequest {
    pub name: String,
    pub auth_mode: String,
    #[serde(default)]
    pub actor_id: Option<Uuid>,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Webhook {
    pub id: Uuid,
    pub channel_id: Uuid,
    pub name: String,
    pub auth_mode: String,
    pub actor_id: Uuid,
    pub actor_display_name: String,
    pub revoked: bool,
    pub created_at: DateTime<Utc>,
    pub rotated_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookCreated {
    pub webhook: Webhook,
    pub secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookList {
    pub items: Vec<Webhook>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAttachment {
    pub id: Uuid,
    pub file_id: Uuid,
    pub filename: String,
    pub byte_size: i64,
    pub mime: Option<String>,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileObject {
    pub id: Uuid,
    pub generation: i64,
    pub filename: String,
    pub byte_size: i64,
    pub mime: Option<String>,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageVersion {
    pub version: i64,
    pub body_md: String,
    pub changed_by: Uuid,
    pub recorded_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageHistory {
    pub message_id: Uuid,
    pub versions: Vec<MessageVersion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReactionState {
    pub message_id: Uuid,
    pub emoji: String,
    pub user_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationChange {
    pub conversation_id: Uuid,
    pub change_seq: i64,
    pub message_id: Uuid,
    pub message_version: Option<i64>,
    pub change_kind: String,
    pub occurred_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftPayload {
    pub schema_version: i16,
    pub body: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedDraft {
    pub generation: Uuid,
    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: Uuid,
    pub context_kind: String,
    pub context_id: Uuid,
    pub generation: Uuid,
    pub version: i64,
    pub consumed_version: i64,
    pub state: String,
    pub payload: Value,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    /// The authenticator or recovery code, for an account with two-step verification on.
    #[serde(default)]
    pub code: Option<String>,
    /// Ask for a long session ("keep me signed in"). Absent is `false`.
    #[serde(default)]
    pub keep_signed_in: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateWorkspaceRequest {
    pub name: String,
    pub time_zone: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateInvitationRequest {
    pub email: String,
    pub role: String,
    /// Optional Team for the new member (always as `MEMBER`).
    #[serde(default)]
    pub team_id: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptInvitationRequest {
    pub token: String,
    pub display_name: String,
    #[serde(default)]
    pub password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateTeamRequest {
    pub name: String,
    /// Optional plain text, like the description edited later; empty is none.
    #[serde(default)]
    pub description: Option<String>,
    /// The Team's first members, each with an explicit role; at least one. The creator is not added unless listed.
    #[serde(default)]
    pub members: Vec<TeamMemberInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct TeamMemberInput {
    pub user_id: Uuid,
    pub role: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateProjectRequest {
    pub name: String,
    pub team_ids: Vec<Uuid>,
    /// Chosen Ticket Prefix; omitted means use the suggestion for the name.
    #[serde(default)]
    pub ticket_prefix: Option<String>,
}

/// Answer to "what Prefix fits this name, and is the typed one usable".
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixCheck {
    pub suggestion: Option<String>,
    pub prefix: Option<PrefixStatus>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixStatus {
    pub value: String,
    pub valid: bool,
    pub available: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateChannelRequest {
    pub name: String,
    pub description: Option<String>,
    pub visibility: String,
    pub team_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct UpdateChannelRequest {
    #[serde(default)]
    pub name: Option<String>,
    pub visibility: Option<String>,
    pub description: Option<String>,
    pub allow_member_invites: Option<bool>,
    #[serde(default)]
    pub expected: Option<ExpectedChannel>,
}

/// What the client had read of the values it now changes (PFI-239): a field that names a value which is
/// neither the stored one nor the requested one refuses the write with `version_conflict`. A field that is
/// left out is not compared; `null` means "I read that it was empty".
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedChannel {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedWorkspace {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedTeam {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedDepartment {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub parent_id: Option<Option<Uuid>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateDmRequest {
    pub user_ids: Vec<Uuid>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct SendMessageRequest {
    /// Markdown (`CONTRACT.md` section 5).
    pub body_md: String,
    pub thread_root_id: Option<Uuid>,
    pub reply_to_id: Option<Uuid>,
    #[serde(default)]
    pub file_ids: Vec<Uuid>,
    /// The input session of the compose box this message was typed in: sending it ends that Draft in the same command.
    #[serde(default)]
    pub expected_draft: Option<SentDraft>,
}

/// `SendMessageRequest.expectedDraft`: the Draft session the message comes from (`PutDraftRequest.generation`). A `version`
/// may be sent as well; ending a session does not depend on it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct SentDraft {
    pub generation: Option<Uuid>,
    #[serde(default, rename = "version")]
    pub _version: Option<serde::de::IgnoredAny>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateFileRequest {
    pub filename: String,
    pub byte_size: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct EditMessageRequest {
    pub expected_version: i64,
    pub body_md: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ReactionRequest {
    pub emoji: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct UpdateReadRequest {
    pub generation: i64,
    pub read_through_seq: i64,
    pub scope: String,
    pub observed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ManualUnreadRequest {
    pub from_seq: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDraftRequest {
    pub context_kind: String,
    pub context_id: Uuid,
    pub generation: Option<Uuid>,
    pub expected_version: Option<i64>,
    pub payload: DraftPayload,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeqLimitQuery {
    pub before_seq: Option<i64>,
    pub after_seq: Option<i64>,
    pub limit: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftQuery {
    pub context_kind: String,
    pub context_id: Uuid,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    #[serde(default)]
    pub q: Option<String>,
    #[serde(default)]
    pub types: Option<String>,
    #[serde(default)]
    pub limit: Option<i64>,
    /// Result tab: all, message, ticket, doc, file, space, view or person. Absent means the directory
    /// lookup that the mention picker and organization pages use.
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
    /// Comma separated State ids chosen with the State chip.
    #[serde(default)]
    pub state_ids: Option<String>,
    /// IANA time zone for `before:` and `after:`.
    #[serde(default)]
    pub tz: Option<String>,
    /// Also find what is in archived Projects and channels (`true`). Default: left out.
    #[serde(default)]
    pub include_archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySearch {
    pub query: String,
    pub results: Vec<DirectoryHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryHit {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: Uuid,
    pub title: String,
    pub subtitle: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub person: Option<DirectoryPerson>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<DirectoryOrganization>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<DirectoryMessageHit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryPerson {
    pub id: Uuid,
    pub display_name: String,
    pub username: Option<String>,
    pub email: String,
    pub organization_id: Uuid,
    pub organization_name: String,
    pub affiliation: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryOrganization {
    pub id: Uuid,
    pub name: String,
    pub time_zone: String,
    pub member_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryMessageHit {
    pub id: Uuid,
    pub conversation_id: Uuid,
    pub author_id: Uuid,
    pub author_name: String,
    pub snippet: String,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationDirectory {
    pub organization: DirectoryOrganization,
    pub members: Vec<DirectoryPerson>,
}

/// One dependency edge: the successor waits for the predecessor to be DONE.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEdge {
    pub id: Uuid,
    pub ticket: TicketRef,
    pub state_name: String,
    pub state_category: String,
    /// Whether this edge currently lets the successor complete (predecessor DONE, or waived).
    pub satisfied: bool,
    pub created_at: DateTime<Utc>,
    /// `BLOCKS` is a forced dependency; `RELATED` is a plain link that never blocks.
    #[serde(default = "blocks_kind")]
    pub kind: String,
    /// A waived dependency stays in place but no longer blocks.
    #[serde(default)]
    pub waived: bool,
    #[serde(default)]
    pub waive_reason: Option<String>,
    /// The predecessor was canceled, so this edge can never be satisfied by completion.
    #[serde(default)]
    pub predecessor_canceled: bool,
    /// The relation no longer fits the Tickets' visibility and needs a person to look at it.
    #[serde(default)]
    pub needs_review: bool,
}

fn blocks_kind() -> String {
    "BLOCKS".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TicketDependencies {
    pub ticket_id: Uuid,
    /// Predecessors this Ticket waits for.
    pub blocked_by: Vec<DependencyEdge>,
    /// Successors that wait for this Ticket.
    pub blocks: Vec<DependencyEdge>,
    /// Plain RELATED links, in both directions.
    #[serde(default)]
    pub related: Vec<DependencyEdge>,
    pub can_edit: bool,
    /// Whether the viewer may waive or restore a dependency of this Ticket.
    #[serde(default)]
    pub can_waive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectView {
    pub id: Uuid,
    /// The Project of a Project View; null for a Team or Workspace View.
    pub project_id: Option<Uuid>,
    #[serde(default = "project_target")]
    pub target_kind: String,
    #[serde(default)]
    pub team_id: Option<Uuid>,
    pub name: String,
    pub layout: String,
    pub scope: String,
    pub owner_id: Uuid,
    pub definition: serde_json::Value,
    /// Set when the stored View was grouped by a Label group that has since been deleted: `definition` is
    /// already the one that falls back to the default grouping, and this names the group that is gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing_label_group_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_planning_ids: Vec<Uuid>,
    pub version: i64,
    pub can_edit: bool,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sprint {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub goal: Option<String>,
    pub state: String,
    pub starts_on: chrono::NaiveDate,
    pub ends_on: chrono::NaiveDate,
    pub version: i64,
    pub started_at: Option<DateTime<Utc>>,
    pub ended_at: Option<DateTime<Utc>>,
    /// IANA zone the Sprint's days are counted in. Fixed when the Sprint starts.
    #[serde(default)]
    pub time_zone: String,
    /// `NONE`, `POINTS` or `HOURS`; copied from the Project when the Sprint is created and fixed
    /// when it starts.
    #[serde(default)]
    pub estimate_unit: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Milestone {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub description: Option<String>,
    pub target_on: Option<chrono::NaiveDate>,
    pub state: String,
    /// Set when the state becomes REACHED, cleared when it leaves REACHED. Null for a Milestone
    /// that was already reached before this was recorded.
    #[serde(default)]
    pub reached_at: Option<chrono::DateTime<chrono::Utc>>,
    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPlanning {
    pub can_manage: bool,
    pub sprints: Vec<Sprint>,
    pub milestones: Vec<Milestone>,
}

fn project_target() -> String {
    "PROJECT".into()
}

/// What closing a Sprint would do, shown before the person confirms.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintClosePreview {
    pub sprint_id: Uuid,
    pub sprint_version: i64,
    pub done: Vec<TicketRef>,
    pub canceled: Vec<TicketRef>,
    /// Unfinished Tasks the viewer can see, which closing carries on. Tasks the viewer cannot see, and
    /// trashed ones (closing releases them), are not listed or counted.
    pub unfinished: Vec<TicketRef>,
    /// PLANNED or ACTIVE Sprints of the Project that can take the unfinished Tasks.
    pub targets: Vec<SprintTarget>,
    /// The Sprint chosen when the person makes no choice: the next Sprint, or none (backlog).
    pub default_target_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintTarget {
    pub id: Uuid,
    pub name: String,
    pub state: String,
    pub starts_on: chrono::NaiveDate,
}

/// One Task's recorded participation in a Sprint.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintResult {
    pub ticket: TicketRef,
    /// DONE, CANCELED, NOT_DONE, REMOVED, or null while the Sprint is still open and for old records.
    pub outcome: Option<String>,
    pub carried_to: Option<SprintTarget>,
    pub carried_from: Option<SprintTarget>,
    pub needs_next_assignment: bool,
    /// True when the Task was in the baseline recorded at start.
    pub in_baseline: bool,
    pub assigned_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintResults {
    pub sprint: Sprint,
    pub baseline_count: Option<i64>,
    pub baseline_recorded_at: Option<DateTime<Utc>>,
    pub results: Vec<SprintResult>,
}

/// A Ticket in a Team or Workspace scope with the places it lives in.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedTicket {
    #[serde(flatten)]
    pub ticket: Ticket,
    pub project_name: String,
    pub channel_name: Option<String>,
    pub state_name: String,
    pub state_category: String,
    /// Whether the viewer follows this Ticket (Watch). Drives the 관찰 lens of My Work.
    #[serde(default)]
    pub watching: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeProject {
    pub id: Uuid,
    pub name: String,
    pub can_edit: bool,
}

/// The Ticket dataset a Team or Workspace scope shows. The same Tickets a Project Board shows,
/// gathered across Projects the viewer can read.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeDataset {
    pub projects: Vec<ScopeProject>,
    pub tickets: Vec<ScopedTicket>,
    /// True when the scope holds more Tickets than were returned.
    pub truncated: bool,
}

/// The result of one Ticket in a bulk change.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkItemResult {
    pub ticket_id: Uuid,
    pub key: Option<String>,
    pub ok: bool,
    /// Machine-readable reason when `ok` is false (for example `dependency_blocked`).
    pub code: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkResult {
    pub total: i64,
    pub succeeded: i64,
    pub failed: i64,
    pub items: Vec<BulkItemResult>,
}

/// What a personal shortcut points at, as far as the viewer may see it. A target the viewer can no
/// longer open has `available = false` and no title, so nothing about it leaks.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRef {
    pub kind: String,
    pub target_id: Uuid,
    pub available: bool,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub project_id: Option<Uuid>,
    pub team_id: Option<Uuid>,
    /// For a View: PROJECT, TEAM or WORKSPACE.
    pub view_target: Option<String>,
    pub layout: Option<String>,
    /// For a Message or File: where to open it.
    #[serde(default)]
    pub conversation_id: Option<Uuid>,
    #[serde(default)]
    pub thread_root_id: Option<Uuid>,
    #[serde(default)]
    pub message_id: Option<Uuid>,
    /// For a Message: where it was written (L23).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<MessagePlace>,
}

/// Where a message was written, for a list to say: a channel by name, or a DM, and whether it is a
/// reply in a thread.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessagePlace {
    /// CHANNEL or DM.
    pub kind: String,
    /// The channel's name; none for a DM.
    pub name: Option<String>,
    pub thread: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteItem {
    #[serde(flatten)]
    pub target: SavedRef,
    pub position: i64,
    pub created_at: DateTime<Utc>,
    /// The folder it sits in; absent at the top level.
    #[serde(default)]
    pub folder_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaterItem {
    pub id: Uuid,
    #[serde(flatten)]
    pub target: SavedRef,
    pub note: Option<String>,
    pub state: String,
    pub version: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// The time this item will come back, if the person set one.
    #[serde(default)]
    pub reminder: Option<ReminderInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReminderInfo {
    pub id: Uuid,
    pub due_at: DateTime<Utc>,
    pub time_zone: String,
    pub state: String,
    pub version: i64,
    pub fired_at: Option<DateTime<Utc>>,
}

/// A Doc page as a pin names it: its live title, read with the viewer's rights.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocRef {
    pub id: Uuid,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinItem {
    pub id: Uuid,
    pub kind: String,
    pub title: String,
    pub url: Option<String>,
    pub ticket: Option<TicketRef>,
    #[serde(default)]
    pub doc: Option<DocRef>,
    pub position: i64,
    pub pinned_by: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPins {
    pub can_manage: bool,
    pub pins: Vec<PinItem>,
}

/// One unsent message of the caller, for the Drafts list.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftItem {
    pub id: Uuid,
    pub context_kind: String,
    pub context_id: Uuid,
    pub conversation_id: Uuid,
    pub thread_root_id: Option<Uuid>,
    /// Channel name, or null for a direct message.
    pub title: Option<String>,
    pub project_id: Option<Uuid>,
    pub preview: String,
    pub updated_at: DateTime<Utc>,
}

/// One working interval of a day, `HH:MM` in the calendar's time zone (`24:00` ends at midnight).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalendarInterval {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalendarHoliday {
    pub date: chrono::NaiveDate,
    pub name: String,
}

/// Working intervals per weekday. An empty list is a day off.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalendarWeek {
    #[serde(default)]
    pub mon: Vec<CalendarInterval>,
    #[serde(default)]
    pub tue: Vec<CalendarInterval>,
    #[serde(default)]
    pub wed: Vec<CalendarInterval>,
    #[serde(default)]
    pub thu: Vec<CalendarInterval>,
    #[serde(default)]
    pub fri: Vec<CalendarInterval>,
    #[serde(default)]
    pub sat: Vec<CalendarInterval>,
    #[serde(default)]
    pub sun: Vec<CalendarInterval>,
}

/// Calendar definition, version 1: weekly working intervals and whole-day holidays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CalendarDefinition {
    pub version: i32,
    pub week: CalendarWeek,
    #[serde(default)]
    pub holidays: Vec<CalendarHoliday>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCalendar {
    pub project_id: Uuid,
    pub version: i64,
    pub time_zone: String,
    pub definition: CalendarDefinition,
    pub updated_at: DateTime<Utc>,
}

/// A draft the person can confirm. It is a proposal only; nothing is stored until it is saved.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarSuggestion {
    pub time_zone: String,
    pub definition: CalendarDefinition,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCalendarView {
    /// Null until a calendar has been created on purpose.
    pub calendar: Option<ProjectCalendar>,
    /// Present while there is no calendar.
    pub suggestion: Option<CalendarSuggestion>,
    pub can_manage: bool,
}

// ---------------------------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------------------------

/// A sum in the Sprint's unit with what it leaves out. `value` is a decimal string; with the unit
/// `NONE` it counts Tasks. A Task without an estimate adds nothing and is counted in
/// `unestimated` (never as 0); one written in another unit is counted in `other_unit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportAmount {
    pub value: String,
    pub tasks: i64,
    pub unestimated: i64,
    pub other_unit: i64,
}

/// Why a Sprint has no figures: it never started (`NO_BASELINE`), or it started before baselines
/// carried estimates and categories (`LEGACY_BASELINE`). Nothing is rebuilt from today's data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportAvailability {
    pub available: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanAdherence {
    /// Start estimates of the planned Tasks that were completed in the Sprint.
    pub completed_from_plan: ReportAmount,
    /// Percent with at most one decimal (`"37.5"`); null when the plan is 0.
    pub percent: Option<String>,
    /// True when the start plan is 0: there is nothing to measure.
    pub not_applicable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BurndownPoint {
    pub at: DateTime<Utc>,
    /// The Sprint-zone day this point closes; null for the point at the start.
    pub day: Option<chrono::NaiveDate>,
    pub remaining: ReportAmount,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeChange {
    pub at: DateTime<Utc>,
    /// `ADDED`, `REMOVED` or `ESTIMATE_CHANGED`.
    pub kind: String,
    pub ticket: TicketRef,
    pub estimate_from: Option<String>,
    pub estimate_to: Option<String>,
    /// An estimate shown here was written in another unit than the Sprint's.
    pub other_unit: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTicket {
    pub ticket: TicketRef,
    pub in_baseline: bool,
    pub added_at: Option<DateTime<Utc>>,
    pub start_category: Option<String>,
    pub start_estimate: Option<String>,
    pub end_category: Option<String>,
    pub end_estimate: Option<String>,
    pub other_unit: bool,
    /// `DONE`, `NOT_DONE`, `CANCELED` or `REMOVED`; null while the assignment is open.
    pub outcome: Option<String>,
    /// Counted in the completed amount.
    pub counted: bool,
    /// `COUNTED`, `OPEN`, `NOT_DONE`, `REOPENED`, `CANCELED`, `REMOVED` or `DONE_BEFORE`.
    pub reason: String,
}

/// The figures of one Sprint for the person asking: only Tickets they can see, from the baseline,
/// the assignment history, the Ticket revisions and the State category history. Nothing is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintReport {
    pub sprint: Sprint,
    pub availability: ReportAvailability,
    /// True while the Sprint is ACTIVE: the end figures are as of `generated_at`.
    pub provisional: bool,
    pub generated_at: DateTime<Utc>,
    /// Always `VISIBLE_TICKETS`: the figures cover the Tickets the viewer can see.
    pub scope: String,
    pub start_plan: Option<ReportAmount>,
    pub completed: Option<ReportAmount>,
    pub remaining: Option<ReportAmount>,
    pub adherence: Option<PlanAdherence>,
    pub burndown: Vec<BurndownPoint>,
    pub changes: Vec<ScopeChange>,
    pub tickets: Vec<ReportTicket>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VelocityEntry {
    pub sprint: Sprint,
    pub included: bool,
    /// Why a Sprint is listed apart: `NO_BASELINE`, `LEGACY_BASELINE`, `DIFFERENT_UNIT` or
    /// `DIFFERENT_POLICY` (another calculation policy version).
    pub reason: Option<String>,
    pub completed: Option<ReportAmount>,
}

/// The completed amount of the last completed Sprints of a Project that share one unit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VelocityReport {
    /// The unit the included Sprints share; `NONE` counts Tasks. Null when no Sprint qualifies.
    pub unit: Option<String>,
    /// The calculation policy version the included Sprints share.
    pub policy_version: Option<i16>,
    pub generated_at: DateTime<Utc>,
    pub scope: String,
    pub sprints: Vec<VelocityEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusDistribution {
    pub not_started: i64,
    pub in_progress: i64,
    pub done: i64,
    pub canceled: i64,
    pub total: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStatusSummary {
    pub generated_at: DateTime<Utc>,
    pub scope: String,
    pub today: chrono::NaiveDate,
    pub due_within_days: i32,
    pub distribution: StatusDistribution,
    /// Open Tickets with a blocking predecessor that is not done and not waived.
    pub blocked: i64,
    /// Open Tickets due within `due_within_days` days from `today`, overdue ones included.
    pub due_soon: i64,
}

// ---------------------------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------------------------

/// One Ticket of the Gantt list with its planned schedule (the end derived from the calendar).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GanttItem {
    pub ticket: TicketRef,
    pub parent_id: Option<Uuid>,
    pub channel_id: Option<Uuid>,
    pub status_category: String,
    pub assignee_name: Option<String>,
    pub revision_no: i64,
    pub schedule: Option<TicketSchedule>,
    /// The Ticket's own due date, a plain calendar date with no zone. It is a separate fact from the planned
    /// schedule: a Ticket may have either, both or neither.
    #[serde(default)]
    pub due_on: Option<chrono::NaiveDate>,
}

/// A blocking dependency between two Tickets the viewer can see.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GanttEdge {
    pub id: Uuid,
    pub predecessor_id: Uuid,
    pub successor_id: Uuid,
    pub waived: bool,
    /// The predecessor's State category; a canceled one blocks until the relation is removed or waived.
    pub predecessor_category: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GanttCalendar {
    pub version: i64,
    pub time_zone: String,
}

/// The Tickets of a Project with their schedules, for the Gantt. Tickets and edges the viewer
/// cannot see are not in it. Paged by Ticket number.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSchedule {
    pub calendar: Option<GanttCalendar>,
    pub can_edit: bool,
    pub items: Vec<GanttItem>,
    pub edges: Vec<GanttEdge>,
    pub next_cursor: Option<String>,
}

// ---- Workspace administration -----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberTeam {
    pub id: Uuid,
    pub name: String,
}

/// A workspace member as every other member may see them: name, email, teams, title and status.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePerson {
    pub user_id: Uuid,
    pub display_name: String,
    pub email: String,
    pub role: String,
    pub state: String,
    pub job_title: Option<String>,
    pub time_zone: Option<String>,
    pub status_emoji: Option<String>,
    pub status_text: Option<String>,
    pub status_clear_at: Option<DateTime<Utc>>,
    pub has_avatar: bool,
    /// The version of the profile photo: it grows with every upload and removal. A page adds it to the photo's address.
    #[serde(default)]
    pub avatar_revision: i64,
    pub teams: Vec<MemberTeam>,
}

/// One row of the member list an owner or admin manages.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMember {
    pub user_id: Uuid,
    pub display_name: String,
    pub email: String,
    pub role: String,
    /// `ACTIVE` or `INACTIVE` (removed from the Workspace; sign-in to the account may still work).
    pub state: String,
    pub joined_at: DateTime<Utc>,
    pub deactivated_at: Option<DateTime<Utc>>,
    /// The account itself is disabled (nobody can sign in with it).
    pub account_disabled: bool,
    pub teams: Vec<MemberTeam>,
}

/// An invitation as the managers see it. `status` is `PENDING`, `ACCEPTED`, `EXPIRED` or `REVOKED`;
/// the link token is never listed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InvitationSummary {
    pub id: Uuid,
    pub email: String,
    pub role: String,
    pub status: String,
    pub expires_at: DateTime<Utc>,
    pub created_at: DateTime<Utc>,
    pub created_by: Option<Uuid>,
    pub created_by_name: Option<String>,
    pub accepted_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    /// The Team named by the invitation, with its state now: `ACTIVE`, `ARCHIVED` or `GONE`.
    pub team_id: Option<Uuid>,
    pub team_name: Option<String>,
    pub team_status: Option<String>,
    /// The last e-mail delivery of the link: `NOT_CONFIGURED`, `SENT` or `FAILED`; null when none was
    /// recorded (an invitation from before e-mail delivery existed). It never changes `status`.
    pub email_status: Option<String>,
    pub email_attempted_at: Option<DateTime<Utc>>,
    pub email_error: Option<String>,
}

/// One Project linked to a Team, as the person asking sees it: the Team's participation role and the
/// person's own access (never another member's).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamProject {
    pub project_id: Uuid,
    pub name: String,
    pub ticket_prefix: String,
    pub archived_at: Option<DateTime<Utc>>,
    /// The Team's participation role (`ADMIN`, `EDITOR`, `VIEWER`); null when only linked.
    pub team_role: Option<String>,
    /// Whether the person asking takes part in the Project. When false the next two are empty.
    pub can_open: bool,
    pub my_role: Option<String>,
    /// Where the person's own access comes from: `DIRECT`, `GROUP`, `TEAM`.
    pub my_sources: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    pub user_id: Uuid,
    pub display_name: String,
    pub email: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditRecord {
    pub id: Uuid,
    pub occurred_at: DateTime<Utc>,
    pub actor_user_id: Option<Uuid>,
    pub actor_name: Option<String>,
    pub action: String,
    pub outcome: String,
    pub target_kind: Option<String>,
    pub target_id: Option<Uuid>,
    /// A readable name for the target (person, Team, Project, Ticket key or invitation e-mail).
    pub target_label: Option<String>,
    /// The person the entry is about when the target is something else (a Team member, a designation).
    pub subject_label: Option<String>,
    pub data: serde_json::Value,
    /// The MCP client the actor used, when the action came through MCP (`data` then has
    /// `via: "mcp"`, `grantId`, `clientPk` and `mcpCallId`); `None` for the web app.
    #[serde(default)]
    pub via: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditPage {
    pub items: Vec<AuditRecord>,
    pub next_cursor: Option<String>,
}

/// A Ticket in a Project's trash, kept until the Project's admin purges it (or the automatic purge, when on).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedTicket {
    pub id: Uuid,
    pub key: String,
    pub title: String,
    pub hierarchy_kind: String,
    pub trashed_at: DateTime<Utc>,
    pub trashed_by: Option<Uuid>,
    pub trashed_by_name: Option<String>,
    /// Also archived: a restore brings it back archived.
    #[serde(default)]
    pub archived: bool,
    /// When the automatic purge takes it; none when the automatic purge is off.
    #[serde(default)]
    pub purge_at: Option<DateTime<Utc>>,
    /// `project_archived`, `children` or `dependencies` while one keeps it from being purged, automatically or by hand.
    #[serde(default)]
    pub purge_blocked: Option<String>,
    /// The Ticket's Project, for the Workspace lists that hold Tickets of several Projects.
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub project_name: Option<String>,
}

/// A Ticket in a Project's archive: kept for the record, readable, not editable.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedTicket {
    pub id: Uuid,
    pub key: String,
    pub title: String,
    pub hierarchy_kind: String,
    pub archived_at: DateTime<Utc>,
    pub archived_by: Option<Uuid>,
    pub archived_by_name: Option<String>,
    /// The Ticket was also moved to the trash; it must be restored from there first.
    pub trashed: bool,
    /// The Ticket's Project, for the Workspace lists that hold Tickets of several Projects.
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub project_name: Option<String>,
}

/// One page of a Project's archive. `total` counts every archived Ticket the reader may see, `matched` those that
/// also match the search and kind; neither depends on how many pages were read. `next_cursor` continues with the
/// same sort, none on the last page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivePage {
    pub items: Vec<ArchivedTicket>,
    pub next_cursor: Option<String>,
    pub matched: i64,
    pub total: i64,
}

/// One page of a Project's trash. `total` counts the whole trash, `matched` the Tickets that also match the search
/// and the archived filter. `next_cursor` continues with the same sort, none on the last page.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    pub items: Vec<TrashedTicket>,
    pub next_cursor: Option<String>,
    pub matched: i64,
    pub total: i64,
}

/// When the finished work of a completed Sprint is archived, if that was scheduled for later.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SprintArchiveSchedule {
    pub sprint_id: Uuid,
    pub due_at: DateTime<Utc>,
    /// The Sprint's time zone, for showing `due_at`.
    pub time_zone: String,
    /// `SCHEDULED` until it runs; then `DONE`, or `CANCELED`.
    pub state: String,
    pub version: i64,
    pub archived_count: Option<i32>,
    pub skipped_count: Option<i32>,
    pub finished_at: Option<DateTime<Utc>>,
}

// ===== Automation (PFI-066 .. 073) =====

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRuleSummary {
    pub id: Uuid,
    pub workspace_id: Uuid,
    /// `PROJECT` or `WORKSPACE`.
    pub scope_kind: String,
    pub project_id: Option<Uuid>,
    pub name: String,
    pub description: Option<String>,
    pub owner_user_id: Uuid,
    pub owner_name: String,
    /// `DRAFT`, `ACTIVE`, `DISABLED` or `SUSPENDED`.
    pub state: String,
    /// `APPROVAL_LOST`, `TARGET_ARCHIVED`, `REPEATED_FAILURES`, `SCOPE_INVALID` or `TRANSITION_REMOVED` while suspended.
    /// `TARGET_ARCHIVED` is not a loss of authority: a channel the rule writes to was archived or put in the trash
    /// (PFI-178). Restoring the channel neither starts the rule nor sends what was queued; a person approves it again.
    pub suspended_reason: Option<String>,
    /// The channel that stopped the rule, for `TARGET_ARCHIVED`; absent for every other reason.
    pub suspended_target: Option<AutomationSuspendedTarget>,
    /// The published version that runs, if any.
    pub active_version_no: Option<i32>,
    /// `EVENT`, `SCHEDULE`, `DUE_DATE` or `MANUAL` (of the active version, else of the draft).
    pub trigger_kind: Option<String>,
    pub draft_revision: i32,
    /// The draft differs from the active version.
    pub has_unpublished_changes: bool,
    /// Runs that ended in a result that needs action in the last 7 days (PFI-128).
    pub recent_problems: AutomationRecentProblems,
    pub updated_at: DateTime<Utc>,
}

/// What stopped a rule that names a target (PFI-178).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSuspendedTarget {
    /// `CHANNEL`.
    pub kind: String,
    pub id: Uuid,
    /// The channel's name; absent when the viewer may not read the channel (a channel in the trash, or a private one).
    pub name: Option<String>,
}

/// What a rule's list row says about its recent runs. The same definition as the run log's `PROBLEMS` result filter:
/// finished runs whose state is `FAILED`, `PARTIAL`, `BLOCKED_PERMISSION`, `BLOCKED_WORKFLOW`, `BLOCKED_MAPPING` or
/// `BLOCKED_LOOP`, queued in the window. It holds counts and times only, never anything about a target.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRecentProblems {
    /// How many such runs were queued since `since`.
    pub count: i64,
    /// The length of the window in days (7), the one the run log offers as "last 7 days".
    pub window_days: i32,
    /// The start of the window (inclusive): the `from` the run log is opened with to list exactly these runs.
    pub since: DateTime<Utc>,
    /// When the latest of them ended; absent when there is none.
    pub latest_at: Option<DateTime<Utc>>,
    /// The result of the rule's latest finished run, whatever its age and kind (`SUCCEEDED` means it has recovered);
    /// absent when no run has finished.
    pub last_finished_state: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationApprovalInfo {
    pub id: Uuid,
    pub approver_user_id: Uuid,
    pub approver_name: String,
    /// `ACTIVATION` or `REAPPROVAL`.
    pub kind: String,
    pub approved_scope: Value,
    pub scope_hash: String,
    pub approved_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationVersionInfo {
    pub id: Uuid,
    pub version_no: i32,
    pub definition: Value,
    pub activated_at: Option<DateTime<Utc>>,
    pub created_by: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRuleDetail {
    #[serde(flatten)]
    pub summary: AutomationRuleSummary,
    /// The editable draft (the JSON definition; see docs/automation.md).
    pub draft: Value,
    pub active_version: Option<AutomationVersionInfo>,
    pub approval: Option<AutomationApprovalInfo>,
    /// Whether the approver may still approve the approved scope (checked now).
    pub approval_valid: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationProblem {
    pub pointer: String,
    pub code: String,
    pub message: String,
    /// Which sentence `message` is, for a client that says it in the person's language; absent on a problem it has no
    /// code for.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_values: Option<std::collections::BTreeMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationValidation {
    pub valid: bool,
    pub problems: Vec<AutomationProblem>,
    /// What activation will approve; send it back to confirm the scope was seen.
    pub scope: Value,
    pub scope_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateAutomationRuleRequest {
    pub workspace_id: Uuid,
    pub scope_kind: String,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Defaults to the caller.
    #[serde(default)]
    pub owner_user_id: Option<Uuid>,
    /// The draft; a minimal empty draft when absent.
    #[serde(default)]
    pub definition: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct UpdateAutomationRuleRequest {
    #[serde(default)]
    pub name: Option<String>,
    /// `null` clears the description.
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub owner_user_id: Option<Uuid>,
    #[serde(default)]
    pub definition: Option<Value>,
    /// Required with `definition`: the `draftRevision` the edit started from.
    #[serde(default)]
    pub expected_draft_revision: Option<i32>,
}

fn double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ConfirmAutomationScopeRequest {
    pub confirm_scope_hash: String,
}

/// A rule with a manual trigger the caller may run from a ticket or a project.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationManualRule {
    pub rule_id: Uuid,
    pub name: String,
    pub button_label: String,
    /// `TICKET` or `PROJECT`.
    pub target_kind: String,
    /// The inputs the person is asked for: `{name, label, valueType, required}`.
    pub variables: Vec<serde_json::Value>,
    pub max_targets: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationManualRuns {
    pub rules: Vec<AutomationManualRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct RunAutomationRuleRequest {
    /// One id per click; sending the same one again queues nothing new.
    pub request_id: Uuid,
    #[serde(default)]
    pub ticket_ids: Vec<Uuid>,
    #[serde(default)]
    pub project_id: Option<Uuid>,
    #[serde(default)]
    pub inputs: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunsAccepted {
    pub run_ids: Vec<Uuid>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunSummary {
    pub id: Uuid,
    pub rule_id: Uuid,
    /// The rule's name now (a run list across rules shows it).
    pub rule_name: String,
    pub version_no: Option<i32>,
    /// `EVENT`, `SCHEDULE`, `DUE_DATE` or `MANUAL`.
    pub trigger_kind: String,
    pub state: String,
    pub state_reason: Option<String>,
    pub target_ticket_id: Option<Uuid>,
    pub target_ticket_key: Option<String>,
    /// The run had a target ticket the viewer may not read: its id and key are left out (shown as a private target).
    #[serde(default)]
    pub target_hidden: bool,
    /// The target ticket is in the trash or purged. Set only for a viewer who may read it where it was.
    #[serde(default)]
    pub target_trashed: bool,
    pub triggered_by_name: Option<String>,
    pub depth: i32,
    pub created_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunStep {
    pub step_no: i32,
    pub action_kind: String,
    pub state: String,
    pub error_code: Option<String>,
    pub params_resolved: Option<serde_json::Value>,
    pub result_refs: serde_json::Value,
    /// The step names a ticket or channel the viewer may not read: its resolved params and results are left out
    /// (`paramsResolved` null, `resultRefs` empty).
    #[serde(default)]
    pub masked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunDetail {
    pub run: AutomationRunSummary,
    pub steps: Vec<AutomationRunStep>,
    /// Which branches were judged and whether they matched.
    pub condition_result: Option<serde_json::Value>,
    /// Whether a retry from the first step that did not succeed is allowed now.
    pub can_retry: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunList {
    pub runs: Vec<AutomationRunSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct AutomationPreviewRequest {
    /// The ticket to judge the draft against (required for event, due-date and manual-ticket rules).
    #[serde(default)]
    pub ticket_id: Option<Uuid>,
    /// An example change of an event rule: the field and its before/after value. Without it the ticket's current
    /// values stand for both sides.
    #[serde(default)]
    pub example_event: Option<AutomationExampleEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct AutomationExampleEvent {
    /// A field of the condition vocabulary (`status`, `assignee`, `priority`, `dueOn`, ...).
    pub field: String,
    #[serde(default)]
    pub before: Option<serde_json::Value>,
    #[serde(default)]
    pub after: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationPreviewAction {
    pub branch: i32,
    pub step_no: i32,
    pub kind: String,
    /// The action's parameters with the variables filled in; nothing has been done.
    pub params: Option<serde_json::Value>,
    /// Why the action cannot be shown or would fail (for example a variable with no value).
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationPreview {
    pub ticket_key: Option<String>,
    /// `NO_TARGET` when the caller cannot read the ticket or it is outside the draft's scope, `NO_MATCH`, or `WOULD_RUN`.
    pub outcome: String,
    pub branches: Vec<serde_json::Value>,
    pub actions: Vec<AutomationPreviewAction>,
    pub note: Option<String>,
    /// Which sentence `note` is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTemplateInput {
    pub name: String,
    /// `STATUS`, `USER`, `CHANNEL`, `TEXT` or `PROJECT` (another project of the Workspace).
    pub kind: String,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTemplate {
    pub id: String,
    pub name: String,
    pub description: String,
    pub trigger_kind: String,
    pub inputs: Vec<AutomationTemplateInput>,
}

/// Someone who may own an Automation rule of the asked kind (PFI-066 #9).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationOwnerCandidate {
    pub id: Uuid,
    pub display_name: String,
    pub username: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationTemplates {
    pub templates: Vec<AutomationTemplate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CreateFromTemplateRequest {
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    #[serde(default)]
    pub name: Option<String>,
    /// Instead of the template's own description.
    #[serde(default)]
    pub description: Option<String>,
    /// Defaults to the caller; must be an active member who may manage the rule.
    #[serde(default)]
    pub owner_user_id: Option<Uuid>,
    #[serde(default)]
    pub inputs: serde_json::Map<String, serde_json::Value>,
    /// The language of the texts the rule writes: `ko-KR` or `en-US`. Without it they are English.
    #[serde(default)]
    pub locale: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// Project and channel lifecycle (PFI-156): archive, unarchive, trash, restore.
// ---------------------------------------------------------------------------------------------

/// The lifecycle state of a Project or a channel, as a command answers it and as the state read gives it. The two marks
/// are independent: a Project is archived, in the trash, both or neither, and restoring from the trash returns it to
/// what it was before (`restoresTo`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceLifecycle {
    /// `PROJECT` or `CHANNEL`.
    pub kind: String,
    pub id: Uuid,
    /// Set while it is archived.
    pub archived_at: Option<DateTime<Utc>>,
    pub archived_by: Option<Uuid>,
    /// Set while it is in the trash. Only a person who may restore it is ever told.
    pub trashed_at: Option<DateTime<Utc>>,
    pub trashed_by: Option<Uuid>,
}

/// The request body of a lifecycle command. Nothing is needed; `expectedState` lets a client that opened a confirmation
/// say which state it saw, and the command is refused, and not run, when the state has changed since.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpaceLifecycleRequest {
    /// `ACTIVE`, `ARCHIVED` or `TRASHED`.
    #[serde(default)]
    pub expected_state: Option<String>,
}

/// A Project or a channel in the trash, as the people who may restore it see it. The content is never shown.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedSpace {
    /// `PROJECT` or `CHANNEL`.
    pub kind: String,
    pub id: Uuid,
    pub name: String,
    /// A Project's Ticket key prefix.
    pub ticket_prefix: Option<String>,
    /// A channel's visibility, `PUBLIC` or `PRIVATE`. A private channel is listed only to someone who runs it.
    pub visibility: Option<String>,
    /// A channel's Project, when it has one, for the line under the name.
    pub project_id: Option<Uuid>,
    pub project_name: Option<String>,
    pub trashed_at: DateTime<Utc>,
    pub trashed_by: Uuid,
    pub trashed_by_name: String,
    /// `ACTIVE`, or `ARCHIVED` when it was archived before it was moved to the trash.
    pub restores_to: String,
    /// When the Workspace's automatic clean-up deletes it: `trashedAt` plus the period. None while the clean-up is off, so
    /// no date is promised that nothing will keep. Only the Workspace's list carries it.
    #[serde(default)]
    pub purge_at: Option<DateTime<Utc>>,
    /// Why this person cannot delete it for good now (`workspace_admin_required`, `channel_manager_required`), so the
    /// screen says so before the confirmation opens. None when they may. Only the Workspace's list carries it.
    #[serde(default)]
    pub purge_refusal: Option<String>,
    /// Why nobody can delete it, by hand or by the clean-up, until something else is dealt with
    /// (`has_bound_tickets`: a private channel that still has Tickets made in it). Only the Workspace's list carries it.
    #[serde(default)]
    pub purge_blocked: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTrash {
    pub items: Vec<TrashedSpace>,
}

/// A Project or a channel that is archived (not in the trash), as the people who run it see it in the Workspace's archive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedSpace {
    /// `PROJECT` or `CHANNEL`.
    pub kind: String,
    pub id: Uuid,
    pub name: String,
    pub ticket_prefix: Option<String>,
    /// A channel's visibility, `PUBLIC` or `PRIVATE`.
    pub visibility: Option<String>,
    pub project_id: Option<Uuid>,
    pub project_name: Option<String>,
    /// A channel's Project is archived too: the channel is read-only because of it as well as by its own mark.
    pub project_archived: bool,
    /// A Project's Tickets that are neither purged nor in the trash.
    pub ticket_count: Option<i64>,
    pub archived_at: DateTime<Utc>,
    pub archived_by: Option<Uuid>,
    pub archived_by_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceArchive {
    pub items: Vec<ArchivedSpace>,
}

/// What a link to a Project or a channel shows to someone who may restore it while it is in the trash: its name, when it
/// was moved and by whom, and what restoring brings back. Anyone else gets "not found".
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceLifecycleState {
    pub lifecycle: SpaceLifecycle,
    pub name: String,
    /// The person asking may restore it from the trash (only ever true for a trashed one).
    pub can_restore: bool,
    /// Set for the people who may restore it; `None` for a Project or channel that is not in the trash.
    pub trashed: Option<TrashedSpace>,
}

/// The request to delete a Project or channel in the trash for good (PFI-170). The name is typed by the person in the
/// confirmation (a channel's with or without its `#`); `expectedTrashedAt` is the time the confirmation was opened for, so a
/// Project or channel that was restored and trashed again since is not deleted on the strength of the old confirmation.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpacePurgeRequest {
    pub confirm_name: String,
    #[serde(default)]
    pub expected_trashed_at: Option<DateTime<Utc>>,
}

/// What a permanent deletion removes, counted over what the person asking may read. A kind that holds content the person
/// cannot read (a private channel they are not in) is named in `restricted` and left out of the counts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpacePurgeCounts {
    pub channels: i64,
    pub tickets: i64,
    pub docs: i64,
    pub messages: i64,
    pub files: i64,
}

/// The confirmation of a permanent deletion: who may run it, what goes and what stays. Read-only and never a proof of
/// anything: the deletion itself checks everything again.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpacePurgeImpact {
    /// `PROJECT` or `CHANNEL`.
    pub kind: String,
    pub id: Uuid,
    pub name: String,
    pub ticket_prefix: Option<String>,
    pub trashed_at: DateTime<Utc>,
    /// The person may delete it for good now. When false, `refusal` says why.
    pub can_purge: bool,
    /// `workspace_admin_required`, `project_admin_required` or `channel_manager_required`; a blocker (`has_bound_tickets`).
    pub refusal: Option<String>,
    pub counts: SpacePurgeCounts,
    /// Kinds of content the person cannot read that are deleted too (`CHANNEL`), without a count.
    pub restricted: Vec<String>,
    /// How long a sign-in counts as recent for this action, in seconds.
    pub reauth_window_seconds: i64,
    /// The person's session is recent enough now.
    pub recently_authenticated: bool,
}

/// The answer to a permanent deletion.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpacePurgeResult {
    pub kind: String,
    pub id: Uuid,
    pub name: String,
    pub ticket_prefix: Option<String>,
    pub counts: SpacePurgeCounts,
    pub purged_at: DateTime<Utc>,
}

/// The Workspace's setting of the automatic clean-up of the trash (PFI-195), as the people who may read it see it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashSettings {
    /// Projects and channels in the trash are deleted for good after `spaceCleanupDays`. Off until an owner or admin
    /// turns it on.
    pub space_cleanup_enabled: bool,
    pub space_cleanup_days: i32,
    /// For `expectedVersion` of the next save; 0 until the first save.
    pub version: i64,
    pub updated_at: Option<DateTime<Utc>>,
    pub updated_by: Option<Uuid>,
    /// The person may change the setting (Workspace owner or admin).
    pub can_manage: bool,
    /// Days a Ticket stays in the trash before the server deletes it, from the server's own setting; 0 when it is off.
    /// Read-only here.
    pub ticket_retention_days: i64,
    pub last_run_at: Option<DateTime<Utc>>,
    pub last_run_purged: Option<i32>,
    pub last_run_held: Option<i32>,
    pub last_run_failed: Option<i32>,
}

/// A save of the setting. `confirmEligible` is the person's yes to the items that the new setting makes due at once: a save
/// that would delete something at the next pass is refused (409 `cleanup_would_delete`, with the counts) until it is given.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrashSettingsUpdate {
    pub space_cleanup_enabled: bool,
    pub space_cleanup_days: i32,
    pub expected_version: i64,
    #[serde(default)]
    pub confirm_eligible: bool,
}

/// One person a member who cannot enter a Project may ask how to take part (PFI-124, PFI-171): a contactable Project
/// admin (a display name and an avatar, nothing else) or, when the Project has none, a Workspace owner or admin.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinGuideContact {
    pub user_id: Uuid,
    pub display_name: String,
    /// Only on a Workspace fallback contact (`OWNER` or `ADMIN`); a Project contact carries no role.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub has_avatar: bool,
    /// The version of the profile photo: it grows with every upload and removal. A page adds it to the photo's address.
    #[serde(default)]
    pub avatar_revision: i64,
}

/// What the screen of a Project the person cannot enter shows: the Project's name, whether it is archived, and up to three
/// people to ask (PFI-171). `contactScope` says who they are: `PROJECT_ADMINS` (contactable admins of the Project, directly
/// granted ones first, then by name) or `WORKSPACE_ADMINS` (the Workspace owner first, then admins, when the Project has no
/// contactable admin; the person themself and disabled accounts are left out in both). Nothing of the Project's other
/// people, roles, counts or content.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectJoinGuide {
    pub project_id: Uuid,
    pub name: String,
    pub archived: bool,
    pub contact_scope: String,
    pub contacts: Vec<JoinGuideContact>,
}

/// The contactable Project admins a Space list carries for a Project the person does not take part in, so that its row can
/// show who to ask without a request of its own (PFI-171). Absent when the Project has none (the guide then falls back to
/// the Workspace's admins) and for a Project the person takes part in.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectJoinContacts {
    pub contact_scope: String,
    pub contacts: Vec<JoinGuideContact>,
}
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanningDeletePreview {
    pub version: i64,
    pub linked_count: i64,
    pub done: i64,
    pub canceled: i64,
    pub unfinished: i64,
}
