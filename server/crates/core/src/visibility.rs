//! One place that answers "may this person see these objects?".
//!
//! Search, Inbox, Later, Reminder and Watch all ask here. Each function answers from the same
//! rules the screens use (`project_role::project_role`, `project_role::channel_allowed`, `access::load_conversation`
//! and the Space listing; the channel rule of the last three is `access::CHANNEL_ACCESS`, which the two that also
//! look at the trash add it to), per container and cached for
//! the call, so the rule is never copied into another SQL string. An object the person cannot see is simply absent from the answer.

use std::collections::{HashMap, HashSet};

use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::access;
use crate::error::CoreError;
use crate::project_role::{channel_allowed, project_role};

struct Cache<'a> {
    actor: Uuid,
    projects: HashMap<Uuid, bool>,
    channels: HashMap<Option<Uuid>, bool>,
    conversations: HashMap<Uuid, bool>,
    workspaces: HashMap<Uuid, bool>,
    conn: &'a mut PgConnection,
}

impl<'a> Cache<'a> {
    fn new(conn: &'a mut PgConnection, actor: Uuid) -> Self {
        Self {
            actor,
            projects: HashMap::new(),
            channels: HashMap::new(),
            conversations: HashMap::new(),
            workspaces: HashMap::new(),
            conn,
        }
    }

    async fn project(&mut self, project_id: Uuid) -> Result<bool, CoreError> {
        if let Some(known) = self.projects.get(&project_id) {
            return Ok(*known);
        }
        let allowed = match project_role(self.conn, project_id, self.actor).await {
            Ok((_, role)) => role.is_some(),
            Err(CoreError::NotFound) => false,
            Err(other) => return Err(other),
        };
        self.projects.insert(project_id, allowed);
        Ok(allowed)
    }

    /// The gate a Ticket's origin channel puts on it.
    async fn ticket_channel(&mut self, channel_id: Option<Uuid>) -> Result<bool, CoreError> {
        if let Some(known) = self.channels.get(&channel_id) {
            return Ok(*known);
        }
        let allowed = channel_allowed(self.conn, channel_id, self.actor).await?;
        self.channels.insert(channel_id, allowed);
        Ok(allowed)
    }

    async fn conversation(&mut self, conversation_id: Uuid) -> Result<bool, CoreError> {
        if let Some(known) = self.conversations.get(&conversation_id) {
            return Ok(*known);
        }
        let allowed = access::load_conversation(self.conn, self.actor, conversation_id)
            .await?
            .is_some_and(|access| access.can_read());
        self.conversations.insert(conversation_id, allowed);
        Ok(allowed)
    }

    async fn member(&mut self, workspace_id: Uuid) -> Result<bool, CoreError> {
        if let Some(known) = self.workspaces.get(&workspace_id) {
            return Ok(*known);
        }
        let allowed = access::workspace_role(self.conn, workspace_id, self.actor)
            .await?
            .is_some();
        self.workspaces.insert(workspace_id, allowed);
        Ok(allowed)
    }
}

/// [`tickets`] as one SQL condition, for asking it of many people at once (an Automation step's audience, the people
/// `work_live` tells of a Ticket change): the person
/// `user` (an SQL expression) may read the ticket row aliased `t`, ignoring its trash state. The same rule, written for
/// a set: [`project_role`] gives a role exactly when the person is an active member of the Workspace and
/// `penfii.in_share_scope(project, NULL, person)` holds (every grant has a rank), and the origin channel is
/// [`channel_allowed`] ([`access::CHANNEL_ACCESS`]). The test `the_set_rule_for_reading_a_ticket_is_visibility_tickets`
/// checks the two agree.
pub(crate) fn ticket_readable_sql(t: &str, user: &str) -> String {
    format!(
        "(EXISTS(SELECT 1 FROM penfii.workspace_members vwm WHERE vwm.workspace_id = {t}.workspace_id
                  AND vwm.user_id = {user} AND vwm.state = 'ACTIVE')
          AND penfii.in_share_scope({t}.project_id, NULL, {user})
          AND ({t}.channel_id IS NULL OR EXISTS(
               SELECT 1 FROM penfii.channels ch
               JOIN penfii.conversations c ON c.id = ch.id AND c.kind = 'CHANNEL'
               LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = {user}
               WHERE ch.id = {t}.channel_id AND COALESCE({readable}, false))))",
        readable = access::CHANNEL_ACCESS.replace("$2", user),
    )
}

/// Tickets the person may open: live or archived (an archived Ticket is read-only but readable, with
/// its links and subscription), never trashed or purged; whose Project the person can read and
/// whose origin channel, if private, the person may enter.
pub async fn tickets(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    tickets_where(conn, actor, ids, true).await
}

/// As [`tickets`], whatever the Tickets' trash state: those the person could read where they are, by their Project and
/// origin channel. For records about a Ticket (an Automation run's history) that stay readable after it is trashed.
pub async fn tickets_in_any_state(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    tickets_where(conn, actor, ids, false).await
}

async fn tickets_where(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
    live_only: bool,
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = sqlx::query(
        "SELECT id, project_id, channel_id FROM penfii.tickets
         WHERE id = ANY($1) AND (NOT $2 OR (trashed_at IS NULL AND purged_at IS NULL))",
    )
    .bind(ids)
    .bind(live_only)
    .fetch_all(&mut *conn)
    .await?;
    let mut cache = Cache::new(conn, actor);
    let mut visible = HashSet::new();
    for row in rows {
        let (id, project, channel): (Uuid, Uuid, Option<Uuid>) = (
            row.try_get("id")?,
            row.try_get("project_id")?,
            row.try_get("channel_id")?,
        );
        if cache.project(project).await? && cache.ticket_channel(channel).await? {
            visible.insert(id);
        }
    }
    Ok(visible)
}

/// Messages that are not deleted, in a conversation the person can read.
pub async fn messages(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = sqlx::query(
        "SELECT id, conversation_id FROM penfii.messages WHERE id = ANY($1) AND deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut cache = Cache::new(conn, actor);
    let mut visible = HashSet::new();
    for row in rows {
        let (id, conversation): (Uuid, Uuid) =
            (row.try_get("id")?, row.try_get("conversation_id")?);
        if cache.conversation(conversation).await? {
            visible.insert(id);
        }
    }
    Ok(visible)
}

/// A File is visible when it is available, not deleted, in a Workspace the person belongs to, and
/// either attached to a live message the person can read, to a live Ticket they can open, to a live Doc
/// comment on a page they can read, or the
/// person's own upload that is not attached yet. Attachments of older message versions give no access.
pub async fn files(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let files = sqlx::query(
        "SELECT id, workspace_id, created_by FROM penfii.files
         WHERE id = ANY($1) AND state = 'AVAILABLE' AND deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let attachments = sqlx::query(
        "SELECT a.file_id, m.conversation_id
         FROM penfii.message_attachments a JOIN penfii.messages m ON m.id = a.message_id
         WHERE a.file_id = ANY($1) AND m.deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut attached_anywhere: HashSet<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT file_id FROM penfii.message_attachments WHERE file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?
    .into_iter()
    .collect();
    // A file on a Ticket is as visible as the live Ticket; on any other Ticket state it is not
    // the uploader's loose upload either.
    let on_tickets: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT file_id, ticket_id FROM penfii.ticket_attachments WHERE file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let ticket_ids: Vec<Uuid> = on_tickets.iter().map(|(_, ticket)| *ticket).collect();
    let open_tickets = tickets(conn, actor, &ticket_ids).await?;
    let mut ticket_files = HashSet::new();
    for (file, ticket) in on_tickets {
        attached_anywhere.insert(file);
        if open_tickets.contains(&ticket) {
            ticket_files.insert(file);
        }
    }
    let in_knowledge = attached_to_knowledge(conn, ids).await?;
    // A File on a Doc comment is as visible as the live comment on a page the person can read, and
    // is never the uploader's loose upload.
    let (on_doc_comments, doc_comment_readable) = doc_comment_files(conn, actor, ids).await?;
    attached_anywhere.extend(on_doc_comments);
    let mut by_file: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
    for row in attachments {
        by_file
            .entry(row.try_get("file_id")?)
            .or_default()
            .push(row.try_get("conversation_id")?);
    }
    let knowledge = knowledge_files(conn, actor, ids).await?;
    let mut cache = Cache::new(conn, actor);
    let mut visible = HashSet::new();
    for row in files {
        let (id, workspace, owner): (Uuid, Uuid, Uuid) = (
            row.try_get("id")?,
            row.try_get("workspace_id")?,
            row.try_get("created_by")?,
        );
        if !cache.member(workspace).await? {
            continue;
        }
        // A File in a Doc is readable by whoever can read that Doc.
        if knowledge.contains(&id) {
            visible.insert(id);
            continue;
        }
        if ticket_files.contains(&id) || doc_comment_readable.contains(&id) {
            visible.insert(id);
            continue;
        }
        if !attached_anywhere.contains(&id) && !in_knowledge.contains(&id) {
            if owner == actor {
                visible.insert(id);
            }
            continue;
        }
        for conversation in by_file.get(&id).into_iter().flatten() {
            if cache.conversation(*conversation).await? {
                visible.insert(id);
                break;
            }
        }
    }
    Ok(visible)
}

/// Conversations (channels and DMs) the person can read now.
pub async fn conversations(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    let mut cache = Cache::new(conn, actor);
    let mut visible = HashSet::new();
    for id in ids {
        if !visible.contains(id) && cache.conversation(*id).await? {
            visible.insert(*id);
        }
    }
    Ok(visible)
}

/// Channels as the Space list shows them: a member, or a public channel that belongs to no Project or
/// Team, or one whose Project (and Team) the person is in. Archived channels follow the same rule.
pub async fn channels(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT ch.id
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         JOIN penfii.workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE ch.id = ANY($1) AND {}",
        access::CHANNEL_READABLE
    ))
    .bind(ids)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Projects and Teams are listed to every active member of their Workspace.
pub async fn projects(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    workspace_listed(conn, actor, "projects", ids).await
}

pub async fn teams(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    workspace_listed(conn, actor, "teams", ids).await
}

async fn workspace_listed(
    conn: &mut PgConnection,
    actor: Uuid,
    table: &str,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(&format!(
        "SELECT t.id FROM penfii.{table} t
         JOIN penfii.workspace_members wm ON wm.workspace_id = t.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         WHERE t.id = ANY($1){}",
        // A Project in the trash is listed to nobody here; the people who may restore it find it in the trash list.
        if table == "projects" {
            " AND t.trashed_at IS NULL"
        } else {
            ""
        }
    ))
    .bind(ids)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Saved Views: a personal View is its owner's; a Project-shared View follows the Project.
pub async fn views(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = sqlx::query(
        "SELECT id, scope, owner_id, project_id, workspace_id FROM penfii.project_views
         WHERE id = ANY($1) AND deleted_at IS NULL",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let mut cache = Cache::new(conn, actor);
    let mut visible = HashSet::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        let scope: String = row.try_get("scope")?;
        let owner: Uuid = row.try_get("owner_id")?;
        let project: Option<Uuid> = row.try_get("project_id")?;
        let workspace: Uuid = row.try_get("workspace_id")?;
        let allowed = if scope == "PERSONAL" {
            owner == actor && cache.member(workspace).await?
        } else {
            match project {
                Some(project) => cache.project(project).await?,
                None => false,
            }
        };
        if allowed {
            visible.insert(id);
        }
    }
    Ok(visible)
}

// ---------------------------------------------------------------------------------------------
// Docs
// ---------------------------------------------------------------------------------------------

/// What a person may do with a Doc page. The rules live here and nowhere
/// else: HTTP, Search, the co-editing socket, attachments and Referenced by all ask this function.
/// `manage` implies `edit` and `edit` implies `read`; `edit` can be narrower than `read` through a
/// `VIEWER` participant, who reads but does not edit.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DocRights {
    pub read: bool,
    pub edit: bool,
    pub manage: bool,
}

/// Whether an active Workspace member can read a live Doc page. SQL over `doc_pages p` and
/// `doc_page_participants pp` joined on that page and the asking person (`$2`).
pub(crate) const DOC_READABLE: &str = "(p.visibility = 'WORKSPACE'
    OR pp.user_id IS NOT NULL
    OR (p.visibility = 'PROJECT' AND penfii.in_share_scope(p.scope_project_id, p.scope_team_id, $2)))";

/// The rights a share scope gives (pages).
///
/// * `WORKSPACE`: every active member reads and edits; `MANAGER` participants, the creator and
///   Workspace OWNER/ADMIN manage.
/// * `PROJECT`: the people of the scope's Project (and, when one is named, of that Team too: the
///   intersection) read and edit, and so do invited participants; only a `MANAGER` participant manages.
///   Being in a Team without being in the Project gives nothing, and Workspace OWNER/ADMIN get nothing extra.
/// * `RESTRICTED` (private): invited participants only; only a `MANAGER` participant manages.
///
/// A `VIEWER` participant row narrows editing to reading in every scope (unless the person manages).
fn share_rights(
    visibility: &str,
    creator: Uuid,
    actor: Uuid,
    workspace_role: &str,
    participant: Option<&str>,
    read: bool,
) -> DocRights {
    let manage = participant == Some("MANAGER")
        || (visibility == "WORKSPACE"
            && (creator == actor || matches!(workspace_role, "OWNER" | "ADMIN")));
    DocRights {
        read,
        edit: manage || (read && participant != Some("VIEWER")),
        manage,
    }
}

/// What a page is shared with: its visibility and, for `PROJECT`, the scope that goes with it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Share {
    pub visibility: String,
    pub scope_project_id: Option<Uuid>,
    pub scope_team_id: Option<Uuid>,
}

impl Share {
    /// Whether going from this share to `to` opens the page to people it did not reach: a wider visibility, or
    /// inside `PROJECT` another Project or Team. Naming a Team inside the same Project is the one change there
    /// that only narrows.
    pub fn widens_to(&self, to: &Share) -> bool {
        let rank = |visibility: &str| match visibility {
            "WORKSPACE" => 2,
            "PROJECT" => 1,
            _ => 0,
        };
        rank(&to.visibility) > rank(&self.visibility)
            || (self.visibility == "PROJECT"
                && to.visibility == "PROJECT"
                && (self.scope_project_id != to.scope_project_id
                    || (self.scope_team_id.is_some() && self.scope_team_id != to.scope_team_id)))
    }
}

/// Whether anybody who is on one of the two participant lists can read, edit or manage the page afterwards where
/// they could not before. The rules are [`share_rights`] and `penfii.in_share_scope`, as for reading. The list
/// decides it and not its shape: taking a `VIEWER` row off a page shared with the Workspace gives editing back.
///
/// Someone who is on neither list has no participant row either time, so only the visibility and scope decide what
/// they get: that is [`Share::widens_to`], which a caller asks as well.
///
/// A person who is no longer a member has nothing now. One who is still on the list (removal keeps the row of a page's
/// creator) is passed over, so that row never stands in the way of a revocation. A list that newly names one is judged
/// as if they were a member, so a stale list that brings them back counts as giving access.
pub(crate) async fn share_gives_more(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    creator: Uuid,
    before: (&Share, &HashMap<Uuid, String>),
    after: (&Share, &HashMap<Uuid, String>),
) -> Result<bool, CoreError> {
    let people: Vec<Uuid> = before.1.keys().chain(after.1.keys()).copied().collect();
    let rows = sqlx::query(
        "SELECT u.id, wm.role,
                penfii.in_share_scope($3, $4, u.id) AS in_before,
                penfii.in_share_scope($5, $6, u.id) AS in_after
         FROM unnest($2::uuid[]) AS u(id)
         LEFT JOIN penfii.workspace_members wm
           ON wm.workspace_id = $1 AND wm.user_id = u.id AND wm.state = 'ACTIVE'",
    )
    .bind(workspace_id)
    .bind(&people)
    .bind(before.0.scope_project_id)
    .bind(before.0.scope_team_id)
    .bind(after.0.scope_project_id)
    .bind(after.0.scope_team_id)
    .fetch_all(&mut *conn)
    .await?;
    for row in rows {
        let person: Uuid = row.try_get("id")?;
        let role: Option<String> = row.try_get("role")?;
        if role.is_none() && before.1.contains_key(&person) {
            continue;
        }
        let rights = |share: &Share, participant: Option<&String>, in_scope: bool| {
            let read = share.visibility == "WORKSPACE"
                || participant.is_some()
                || (share.visibility == "PROJECT" && in_scope);
            share_rights(
                &share.visibility,
                creator,
                person,
                role.as_deref().unwrap_or("MEMBER"),
                participant.map(String::as_str),
                read,
            )
        };
        let old = match role {
            Some(_) => rights(before.0, before.1.get(&person), row.try_get("in_before")?),
            None => DocRights::default(),
        };
        let new = match (&role, after.1.get(&person)) {
            (None, None) => DocRights::default(),
            (_, participant) => rights(after.0, participant, row.try_get("in_after")?),
        };
        if (new.read && !old.read) || (new.edit && !old.edit) || (new.manage && !old.manage) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub async fn doc_rights(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, DocRights>, CoreError> {
    doc_rights_in(conn, actor, ids, Some(false)).await
}

/// What a person may do with a Doc page that is in the trash (not erased). The share rules are those of the live page, so
/// whoever could read it can read it in the trash and whoever managed it manages it there (restore and purge are
/// decided from `manage`). Nobody edits a page in the trash: `edit` is always false. A page in an archived or trashed
/// Project keeps its `manage`: restoring it is refused for that reason by the restore itself, with its own answer.
pub async fn trashed_doc_rights(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashMap<Uuid, DocRights>, CoreError> {
    doc_rights_in(conn, actor, ids, Some(true)).await
}

/// Whether the person may read the page, live or in the trash (not erased), answered by one statement: a restore or a
/// delete that commits around it cannot make the page look like neither.
pub async fn reads_kept_doc(
    conn: &mut PgConnection,
    actor: Uuid,
    id: Uuid,
) -> Result<bool, CoreError> {
    Ok(doc_rights_in(conn, actor, &[id], None)
        .await?
        .get(&id)
        .is_some_and(|rights| rights.read))
}

async fn doc_rights_in(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
    // `None`: either state, for [`reads_kept_doc`] and [`doc_files`], which look at `read` only.
    trashed: Option<bool>,
) -> Result<HashMap<Uuid, DocRights>, CoreError> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let state = match trashed {
        Some(true) => "p.deleted_at IS NOT NULL AND p.purged_at IS NULL",
        Some(false) => "p.deleted_at IS NULL",
        None => "p.purged_at IS NULL",
    };
    let trashed = trashed == Some(true);
    let rows = sqlx::query(&format!(
        "SELECT p.id, p.visibility, p.created_by, wm.role AS workspace_role, pp.access_role,
                {DOC_READABLE} AS can_read,
                EXISTS (SELECT 1 FROM penfii.projects pr WHERE pr.id IN (p.project_id, p.scope_project_id)
                        AND (pr.archived_at IS NOT NULL OR pr.trashed_at IS NOT NULL)) AS project_closed
         FROM penfii.doc_pages p
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = p.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
         LEFT JOIN penfii.doc_page_participants pp ON pp.page_id = p.id AND pp.user_id = $2
         WHERE p.id = ANY($1) AND {state}",
    ))
    .bind(ids)
    .bind(actor)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = HashMap::new();
    for row in rows {
        let id: Uuid = row.try_get("id")?;
        let visibility: String = row.try_get("visibility")?;
        let creator: Uuid = row.try_get("created_by")?;
        let workspace_role: String = row.try_get("workspace_role")?;
        let participant: Option<String> = row.try_get("access_role")?;
        let mut rights = share_rights(
            &visibility,
            creator,
            actor,
            &workspace_role,
            participant.as_deref(),
            row.try_get("can_read")?,
        );
        // A page placed in an archived Project is read-only, and in one in the trash too: who may still read it is the
        // share scope's own rule (a page shared with the Workspace or with invited people stays readable; a page shared
        // with the Project's people is not, `penfii.in_share_scope`). Nobody edits or manages it until the Project is back.
        if row.try_get::<bool, _>("project_closed")? {
            rights.edit = false;
            rights.manage = rights.manage && trashed;
        }
        if trashed {
            rights.edit = false;
        }
        out.insert(id, rights);
    }
    Ok(out)
}

/// Doc pages the person may read. Deleted pages and pages of other Workspaces are absent.
pub async fn docs(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    Ok(doc_rights(conn, actor, ids)
        .await?
        .into_iter()
        .filter(|(_, rights)| rights.read)
        .map(|(id, _)| id)
        .collect())
}

/// Files that Docs make readable: a File attached to a Doc page the person can read, live or in the trash.
pub async fn doc_files(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = sqlx::query(
        "SELECT DISTINCT df.file_id, df.page_id
         FROM penfii.doc_page_files df
         JOIN penfii.files f ON f.id = df.file_id AND f.state = 'AVAILABLE' AND f.deleted_at IS NULL
         WHERE df.file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    // A file only an automatic record holds (PFI-355) is for the page's editors, and for nobody while the page is in
    // the trash or once the record is gone.
    let recorded = sqlx::query(
        "SELECT DISTINCT rf.file_id, r.page_id
         FROM penfii.doc_record_files rf
         JOIN penfii.live_doc_records r ON r.id = rf.record_id
         JOIN penfii.doc_pages p ON p.id = r.page_id AND p.deleted_at IS NULL
         JOIN penfii.files f ON f.id = rf.file_id AND f.state = 'AVAILABLE' AND f.deleted_at IS NULL
         WHERE rf.file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let pages: Vec<Uuid> = rows
        .iter()
        .chain(&recorded)
        .map(|r| r.try_get("page_id"))
        .collect::<Result<_, _>>()?;
    // A page in the trash is read-only for whoever could read it, so the pictures and files in it stay readable too.
    // Both states are asked in one statement, as `reads_kept_doc` does: a restore that commits between two of them
    // makes the page look like neither.
    let readable = doc_rights_in(conn, actor, &pages, None).await?;
    let mut out = HashSet::new();
    for row in rows {
        let page: Uuid = row.try_get("page_id")?;
        if readable.get(&page).is_some_and(|rights| rights.read) {
            out.insert(row.try_get("file_id")?);
        }
    }
    for row in recorded {
        let page: Uuid = row.try_get("page_id")?;
        if readable.get(&page).is_some_and(|rights| rights.edit) {
            out.insert(row.try_get("file_id")?);
        }
    }
    Ok(out)
}

/// Files on Doc comments: every file that sits on one (readable or not), and those whose live comment
/// is on a page the person can read.
async fn doc_comment_files(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<(HashSet<Uuid>, HashSet<Uuid>), CoreError> {
    let rows = sqlx::query(
        "SELECT cf.file_id, c.page_id, (c.deleted_at IS NULL) AS live
         FROM penfii.doc_comment_files cf
         JOIN penfii.doc_comments c ON c.id = cf.comment_id
         WHERE cf.file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    let pages: Vec<Uuid> = rows
        .iter()
        .map(|r| r.try_get("page_id"))
        .collect::<Result<_, _>>()?;
    let readable_pages = docs(conn, actor, &pages).await?;
    let mut bound = HashSet::new();
    let mut readable = HashSet::new();
    for row in rows {
        let file: Uuid = row.try_get("file_id")?;
        bound.insert(file);
        if row.try_get::<bool, _>("live")?
            && readable_pages.contains(&row.try_get::<Uuid, _>("page_id")?)
        {
            readable.insert(file);
        }
    }
    Ok((bound, readable))
}

/// Files that are attached to a Doc page at all (readable or not). Such a file
/// is no longer "the uploader's own unattached upload": its readers are the Doc's.
pub async fn attached_to_knowledge(
    conn: &mut PgConnection,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT file_id FROM penfii.doc_page_files WHERE file_id = ANY($1)
         UNION SELECT file_id FROM penfii.doc_record_files WHERE file_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

/// Readable through a Doc page (the clause D12 adds to `files`).
pub async fn knowledge_files(
    conn: &mut PgConnection,
    actor: Uuid,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    doc_files(conn, actor, ids).await
}

/// Whether the scope fields fit the `visibility`, without looking anything up.
pub(crate) fn check_share_shape(
    visibility: &str,
    project: Option<Uuid>,
    team: Option<Uuid>,
) -> Result<(), CoreError> {
    if visibility != "PROJECT" {
        if project.is_some() || team.is_some() {
            return Err(CoreError::validation(
                "a Project or Team scope goes with visibility PROJECT only",
            ));
        }
    } else if project.is_none() {
        return Err(CoreError::validation("visibility PROJECT needs a Project"));
    }
    Ok(())
}

/// Checks the scope fields that go with a share `visibility` and returns them as they are stored.
/// `PROJECT` needs a Project of the Workspace; a Team may be named only if it is one of that Project's
/// Teams (it narrows the Project's people). The other scopes carry neither. Sharing into a Project is
/// for its participants: a Project's inside is not open to anyone else, to write into or to hand out.
pub async fn check_share_scope(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace_id: Uuid,
    visibility: &str,
    project: Option<Uuid>,
    team: Option<Uuid>,
) -> Result<(Option<Uuid>, Option<Uuid>), CoreError> {
    check_share_shape(visibility, project, team)?;
    let Some(project) = project else {
        return Ok((None, None));
    };
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.projects WHERE id=$1 AND workspace_id=$2)",
    )
    .bind(project)
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    if !found {
        return Err(CoreError::validation("unknown Project"));
    }
    crate::access::require_project_participant(conn, project, actor).await?;
    // Sharing a page with an archived Project's people writes into it, as filing it there would.
    let archived = crate::project_role::project_is_archived(conn, project).await?;
    if archived {
        return Err(CoreError::project_not_writable("project_archived"));
    }
    if let Some(team) = team {
        let linked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.project_teams WHERE project_id=$1 AND team_id=$2)",
        )
        .bind(project)
        .bind(team)
        .fetch_one(&mut *conn)
        .await?;
        if !linked {
            return Err(CoreError::validation(
                "the Team is not one of the Project's Teams",
            ));
        }
    }
    Ok((Some(project), team))
}

/// What an archived Project or channel holds. Search leaves these out unless it is asked to include archived places:
/// an archived Project's Tickets, Docs, saved views and messages, and an archived channel's messages, stay readable
/// (that is what archiving means) but are not what a search is looking for. The ids that are in an archived place are
/// returned; the caller drops them. Nothing here widens what a person may see: ask it only of ids they may read.
pub async fn in_archived_places(
    conn: &mut PgConnection,
    kind: ArchivedKind,
    ids: &[Uuid],
) -> Result<HashSet<Uuid>, CoreError> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let sql = match kind {
        ArchivedKind::Ticket => {
            "SELECT t.id FROM penfii.tickets t JOIN penfii.projects p ON p.id = t.project_id
             WHERE t.id = ANY($1) AND p.archived_at IS NOT NULL"
        }
        ArchivedKind::Message => {
            "SELECT m.id FROM penfii.messages m
             JOIN penfii.channels ch ON ch.id = m.conversation_id
             LEFT JOIN penfii.projects p ON p.id = ch.project_id
             WHERE m.id = ANY($1) AND (ch.archived_at IS NOT NULL OR p.archived_at IS NOT NULL)"
        }
        ArchivedKind::Doc => {
            "SELECT d.id FROM penfii.doc_pages d JOIN penfii.projects p ON p.id = d.project_id
             WHERE d.id = ANY($1) AND p.archived_at IS NOT NULL"
        }
        ArchivedKind::View => {
            "SELECT v.id FROM penfii.project_views v JOIN penfii.projects p ON p.id = v.project_id
             WHERE v.id = ANY($1) AND p.archived_at IS NOT NULL"
        }
        ArchivedKind::Channel => {
            "SELECT ch.id FROM penfii.channels ch LEFT JOIN penfii.projects p ON p.id = ch.project_id
             WHERE ch.id = ANY($1) AND (ch.archived_at IS NOT NULL OR p.archived_at IS NOT NULL)"
        }
        ArchivedKind::Project => {
            "SELECT p.id FROM penfii.projects p WHERE p.id = ANY($1) AND p.archived_at IS NOT NULL"
        }
    };
    let found: Vec<Uuid> = sqlx::query_scalar(sql)
        .bind(ids)
        .fetch_all(&mut *conn)
        .await?;
    Ok(found.into_iter().collect())
}

/// The kinds of thing [`in_archived_places`] answers for.
#[derive(Debug, Clone, Copy)]
pub enum ArchivedKind {
    Ticket,
    Message,
    Doc,
    View,
    Channel,
    Project,
}
