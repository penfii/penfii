//! Channels, direct messages, and conversation metadata.
//! Message commands live in `messages`. Read cursors live in `reads`.

mod messages;
mod name;
pub mod queries;
mod reads;
mod shared_rights;
pub(crate) mod unread;
pub(crate) use reads::{has_read, lock_reader};
pub mod recovery;

pub(crate) use messages::{CreatedMessage, check_message_body, persist_created_message};
pub use messages::{
    DeleteMessage, EditMessage, ReactionCommand, SendMessage, add_reaction, delete_message,
    edit_message, list_messages, list_thread, locate_message, message_history, remove_reaction,
    send_message,
};
pub use reads::{
    ManualUnread, UpdateRead, get_conversation_read, get_thread_read, manual_conversation_unread,
    manual_thread_unread, update_conversation_read, update_thread_read,
};
pub use shared_rights::{Readable, SharedRights, Unknown};
pub use unread::conversation_counts;

use chrono::{DateTime, Utc};
use penfii_contracts::{Channel, ChannelMember, Conversation, DirectMessage, ReadState};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::access::{self, ConvAccess};
use crate::error::CoreError;
use crate::identity::require_label;
use crate::platform::ChangeNotice;

#[derive(sqlx::FromRow)]
pub(crate) struct ChannelRow {
    pub(crate) id: Uuid,
    pub(crate) workspace_id: Uuid,
    name: String,
    description: Option<String>,
    topic: Option<String>,
    visibility: String,
    team_id: Option<Uuid>,
    project_id: Option<Uuid>,
    allow_member_invites: bool,
    archived_at: Option<DateTime<Utc>>,
    archived_by: Option<Uuid>,
    role: Option<String>,
}

/// Creates a channel; the creator becomes its manager. A channel is known by its id: its name is a
/// label, and another channel may carry the same one, in the same place or elsewhere (so a name
/// says nothing about channels the creator cannot see).
///
/// What keeps a retry from making a second channel is the idempotency key, not the name: the same
/// key with the same request returns the channel the first request made, the same key with a
/// different request is refused (`idempotency_conflict`), and a request without a key always
/// creates. The key is the creator's own (per person and Workspace), and the permission checks run
/// again before a stored result is returned.
#[allow(clippy::too_many_arguments)]
pub async fn create_channel(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: &str,
    description: Option<&str>,
    visibility: &str,
    team_id: Option<Uuid>,
    project_id: Option<Uuid>,
    idempotency_key: Option<&str>,
) -> Result<Channel, CoreError> {
    let name = require_label(name, "name")?;
    let description = crate::mdbody::short_field(description, 2000, "description is invalid")?;
    if visibility != "PUBLIC" && visibility != "PRIVATE" {
        return Err(CoreError::validation(
            "visibility must be PUBLIC or PRIVATE",
        ));
    }
    // A Team narrows a Project's people; it is not a place to share on its own.
    if team_id.is_some() && project_id.is_none() {
        return Err(CoreError::validation(
            "a Team needs the Project it narrows (projectId)",
        ));
    }
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    let role = access::require_member(&mut tx, workspace_id, actor_id).await?;
    let workspace_admin = role == "OWNER" || role == "ADMIN";
    if let Some(team_id) = team_id {
        crate::teams::team_open_for_writes(&mut tx, workspace_id, team_id).await?;
    }
    if let Some(project_id) = project_id {
        let exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.projects WHERE id = $1 AND workspace_id = $2 AND trashed_at IS NULL)",
        )
        .bind(project_id)
        .bind(workspace_id)
        .fetch_one(&mut *tx)
        .await?;
        if !exists {
            return Err(CoreError::NotFound);
        }
        if let Some(team_id) = team_id {
            let linked: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM penfii.project_teams WHERE project_id = $1 AND team_id = $2)",
            )
            .bind(project_id)
            .bind(team_id)
            .fetch_one(&mut *tx)
            .await?;
            if !linked {
                return Err(CoreError::validation(
                    "the Team is not one of the Project's Teams",
                ));
            }
        }
        // A Workspace admin has no way into a Project they do not take part in: its channels are made by its own admins.
        let (_, project_role) =
            crate::project_role::project_role(&mut tx, project_id, actor_id).await?;
        if !project_role
            .as_deref()
            .is_some_and(crate::project_role::can_manage)
        {
            return Err(CoreError::forbidden("project admin required"));
        }
        // An archived Project takes no new channel.
        let archived = crate::project_role::project_is_archived(&mut tx, project_id).await?;
        if archived {
            return Err(CoreError::project_not_writable("project_archived"));
        }
        // A Team narrows who takes part: the creator has to be one of them, being a Project admin is no way around it.
        if team_id.is_some() {
            let takes_part: bool = sqlx::query_scalar("SELECT penfii.in_share_scope($1, $2, $3)")
                .bind(project_id)
                .bind(team_id)
                .bind(actor_id)
                .fetch_one(&mut *tx)
                .await?;
            if !takes_part {
                return Err(CoreError::forbidden(
                    "the creator has to take part through the Team",
                ));
            }
        }
    } else if !workspace_admin {
        return Err(CoreError::forbidden("workspace owner or admin required"));
    }
    let request = serde_json::json!({
        "name": name, "description": description, "visibility": visibility,
        "teamId": team_id, "projectId": project_id,
    });
    if let Some(key) = idempotency_key
        && let Some(channel) = crate::platform::replay::<Channel>(
            &mut tx,
            workspace_id,
            actor_id,
            key,
            "channel.create",
            &request,
        )
        .await?
    {
        tx.commit().await?;
        return Ok(channel);
    }
    // PFI-360: after the replay, so that a retry is not refused for the channel it made itself.
    name::lock(&mut tx, workspace_id, project_id).await?;
    name::refuse_taken(&mut tx, actor_id, workspace_id, project_id, None, &name).await?;
    let channel = insert_channel(
        &mut tx,
        actor_id,
        workspace_id,
        &name,
        description.as_deref(),
        visibility,
        team_id,
        project_id,
    )
    .await?;
    if let Some(key) = idempotency_key {
        crate::platform::finish(&mut tx, workspace_id, actor_id, key, 201, &channel).await?;
    }
    tx.commit().await?;
    Ok(channel)
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn insert_channel(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    actor_id: Uuid,
    workspace_id: Uuid,
    name: &str,
    description: Option<&str>,
    visibility: &str,
    team_id: Option<Uuid>,
    project_id: Option<Uuid>,
) -> Result<Channel, CoreError> {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO penfii.conversations (id, workspace_id, kind) VALUES ($1, $2, 'CHANNEL')",
    )
    .bind(id)
    .bind(workspace_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO penfii.channels (id, team_id, project_id, name, visibility, description)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(team_id)
    .bind(project_id)
    .bind(name)
    .bind(visibility)
    .bind(description)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "INSERT INTO penfii.channel_members (channel_id, user_id, role)
         VALUES ($1, $2, 'MANAGER')",
    )
    .bind(id)
    .bind(actor_id)
    .execute(&mut **tx)
    .await?;
    crate::events::emit_simple(
        tx,
        workspace_id,
        "CHANNEL",
        id,
        "channel.created",
        Some(actor_id),
        serde_json::json!({"projectId": project_id, "teamId": team_id}),
    )
    .await?;
    Ok(Channel {
        id,
        workspace_id,
        name: name.to_string(),
        description: description.map(str::to_string),
        topic: None,
        visibility: visibility.to_string(),
        team_id,
        project_id,
        allow_member_invites: false,
        archived_at: None,
        archived_by: None,
        role: Some("MANAGER".to_string()),
        unread_count: 0,
    })
}

/// The channel, when `actor_id` may change its settings: a channel MANAGER, an admin of its
/// Project, or a Workspace owner/admin for a public Workspace-wide channel.
/// Who the actor is to a channel, in the terms the management rules use. Managing a channel and
/// reading it are different things (FEA-049): a Project's admin manages its private channels without
/// being able to read them, and a manager's role counts only while the Project still has them.
pub(crate) struct Standing {
    pub(crate) row: ChannelRow,
    pub(crate) access: ConvAccess,
    /// The effective MANAGER role of this channel.
    pub(crate) manager: bool,
    /// An admin of the channel's Project.
    pub(crate) project_admin: bool,
    pub(crate) workspace_role: String,
}

impl Standing {
    pub(crate) fn can_read(&self) -> bool {
        self.access.can_read()
    }

    /// The two people who run a channel's people and settings: its manager and its Project's admin.
    pub(crate) fn runs_channel(&self) -> bool {
        self.manager || self.project_admin
    }

    /// The answer to something the actor may not do. Someone who cannot read the channel and does not
    /// run it is not told that it exists; the others are told they lack the right.
    pub(crate) fn refusal(&self) -> CoreError {
        if self.can_read() || self.runs_channel() {
            CoreError::forbidden("channel manager required")
        } else {
            CoreError::NotFound
        }
    }
}

pub(crate) async fn standing(
    conn: &mut PgConnection,
    actor_id: Uuid,
    channel_id: Uuid,
) -> Result<Standing, CoreError> {
    let Some(row) = load_channel(conn, channel_id, actor_id).await? else {
        return Err(CoreError::NotFound);
    };
    let workspace_role = access::require_member(conn, row.workspace_id, actor_id).await?;
    let Some(access) = access::load_conversation(conn, actor_id, channel_id).await? else {
        return Err(CoreError::NotFound);
    };
    let project_admin = match row.project_id {
        Some(project_id) => crate::project_role::project_role(conn, project_id, actor_id)
            .await?
            .1
            .as_deref()
            .is_some_and(crate::project_role::can_manage),
        None => false,
    };
    let manager = row.role.as_deref() == Some("MANAGER");
    Ok(Standing {
        row,
        access,
        manager,
        project_admin,
        workspace_role,
    })
}

/// The right to use a channel's webhooks (FEA-049). In a private channel, issuing a posting credential
/// (create, rotate) is for someone who may post there: its manager, or an admin of its Project who can
/// read it. Seeing the webhooks and revoking one only takes the channel to be run by the actor (its
/// manager or its Project's admin): revoking ends a credential and gives no access to the content.
/// Public channels keep the settings rule.
pub(crate) async fn require_webhook_access(
    conn: &mut PgConnection,
    actor_id: Uuid,
    channel_id: Uuid,
    issuing: bool,
) -> Result<ChannelRow, CoreError> {
    let st = standing(conn, actor_id, channel_id).await?;
    if st.row.visibility != "PRIVATE" {
        return require_channel_settings(conn, actor_id, channel_id).await;
    }
    let allowed = if issuing {
        st.manager || (st.project_admin && st.can_read())
    } else {
        st.runs_channel()
    };
    if allowed {
        Ok(st.row)
    } else {
        Err(st.refusal())
    }
}

pub(crate) async fn require_channel_settings(
    conn: &mut PgConnection,
    actor_id: Uuid,
    channel_id: Uuid,
) -> Result<ChannelRow, CoreError> {
    let Some(row) = load_channel(conn, channel_id, actor_id).await? else {
        return Err(CoreError::NotFound);
    };
    let workspace_role = access::require_member(conn, row.workspace_id, actor_id).await?;
    let project_admin = match row.project_id {
        Some(project_id) => crate::project_role::project_role(conn, project_id, actor_id)
            .await?
            .1
            .as_deref()
            .is_some_and(crate::project_role::can_manage),
        None => false,
    };
    let workspace_admin = workspace_role == "OWNER" || workspace_role == "ADMIN";
    let manager = row.role.as_deref() == Some("MANAGER");
    let global_public = row.project_id.is_none() && row.visibility != "PRIVATE" && workspace_admin;
    if !manager && !project_admin && !global_public {
        if access::require_read(conn, actor_id, channel_id)
            .await
            .is_err()
        {
            return Err(CoreError::NotFound);
        }
        return Err(CoreError::forbidden("channel manager required"));
    }
    Ok(row)
}

/// Who may change a channel's settings at all, with what they are to it.
async fn require_settings_standing(
    conn: &mut PgConnection,
    actor_id: Uuid,
    channel_id: Uuid,
) -> Result<Standing, CoreError> {
    let st = standing(conn, actor_id, channel_id).await?;
    let workspace_admin = st.workspace_role == "OWNER" || st.workspace_role == "ADMIN";
    let global_public =
        st.row.project_id.is_none() && st.row.visibility != "PRIVATE" && workspace_admin;
    if !st.runs_channel() && !global_public {
        return Err(st.refusal());
    }
    Ok(st)
}

/// Changes a channel's name, visibility, description or member-invitation switch.
///
/// * The name (PFI-360): the same people as the description. Another name of the same place is refused
///   ([`name::refuse_taken`]); links, webhooks and subscriptions follow the channel, and no message is posted.
/// * The description and the switch: the channel's manager and its Project's admin (and a Workspace
///   owner or admin for a public Workspace-wide channel, which has no switch to change).
/// * Public -> private: the same people. Private -> public shows the past messages to people who could
///   not read them, so only the channel's own manager may do it; an admin who cannot read the channel
///   cannot open it to themself that way.
/// * A change of visibility makes or removes no membership. The people who read it only through its
///   public rule hear that their access changed.
#[allow(clippy::too_many_arguments)]
pub async fn update_channel(
    pool: &PgPool,
    actor_id: Uuid,
    channel_id: Uuid,
    name: Option<&str>,
    visibility: Option<&str>,
    description: Option<&str>,
    allow_member_invites: Option<bool>,
    expected: Option<&penfii_contracts::ExpectedChannel>,
) -> Result<(Channel, Vec<ChangeNotice>), CoreError> {
    if name.is_none()
        && visibility.is_none()
        && description.is_none()
        && allow_member_invites.is_none()
    {
        return Err(CoreError::validation(
            "name, visibility, description or allowMemberInvites is required",
        ));
    }
    let name = name.map(|name| require_label(name, "name")).transpose()?;
    if let Some(visibility) = visibility
        && visibility != "PUBLIC"
        && visibility != "PRIVATE"
    {
        return Err(CoreError::validation(
            "visibility must be PUBLIC or PRIVATE",
        ));
    }
    // `None` leaves the description, an empty text clears it, anything else is Markdown (the write contract of `mdbody`).
    let description = match description {
        None => None,
        Some(text) => Some(crate::mdbody::short_field(
            Some(text),
            2000,
            "description is invalid",
        )?),
    };
    let mut tx = pool.begin().await?;
    // The gate is taken first, as for every change of who reads a channel. It is not counted as an access change here: an
    // edit of the description changes none, and the row trigger counts the visibility or the invitation switch when one is
    // written.
    crate::platform::permission_admin_lock(
        &mut tx,
        crate::platform::ChangeOf::Conversation(channel_id),
        Some(actor_id),
    )
    .await?;
    // PFI-334: the rights before the row, which a long deletion may hold, and again under its lock.
    let before = require_settings_standing(&mut tx, actor_id, channel_id).await?;
    // PFI-360: the lock of the names comes before the channel's row, as when a channel is made.
    if name.is_some() {
        name::lock(&mut tx, before.row.workspace_id, before.row.project_id).await?;
    }
    // The channel is read and changed under one lock: the visibility the rules below start from cannot
    // be changed by someone else in between (a private channel opened by a non-manager that way).
    sqlx::query("SELECT 1 FROM penfii.channels WHERE id = $1 FOR UPDATE")
        .bind(channel_id)
        .fetch_optional(&mut *tx)
        .await?;
    let st = require_settings_standing(&mut tx, actor_id, channel_id).await?;
    if let (Some(read), Some(wanted)) = (
        expected.and_then(|read| read.description.as_ref()),
        description.as_ref(),
    ) {
        let stored: Option<String> =
            sqlx::query_scalar("SELECT description FROM penfii.channels WHERE id = $1")
                .bind(channel_id)
                .fetch_one(&mut *tx)
                .await?;
        CoreError::unless_read(
            Some(crate::organization::as_stored(read.as_deref())),
            &stored,
            wanted,
        )?;
    }
    // The name the channel had, when this changes it.
    let renamed_from = match &name {
        Some(wanted) => {
            if let Some(read) = expected.and_then(|read| read.name.as_deref()) {
                CoreError::unless_read(Some(read.trim()), &st.row.name.as_str(), &wanted.as_str())?;
            }
            (*wanted != st.row.name).then(|| st.row.name.clone())
        }
        None => None,
    };
    // Only a name that really differs is compared: a change of letter case or spacing, and a description of a channel
    // that already shares its name, go through.
    if let (Some(old), Some(new)) = (&renamed_from, &name)
        && !name::same(&mut tx, old, new).await?
    {
        name::refuse_taken(
            &mut tx,
            actor_id,
            st.row.workspace_id,
            st.row.project_id,
            Some(channel_id),
            new,
        )
        .await?;
    }
    let was = st.row.visibility.clone();
    let changes_visibility = visibility.is_some_and(|v| v != was);
    if changes_visibility && was == "PRIVATE" && !st.manager {
        // Private -> public: only the channel's own manager.
        return Err(CoreError::forbidden(
            "only a channel manager makes a private channel public",
        ));
    }
    let changes_switch = allow_member_invites.is_some_and(|v| v != st.row.allow_member_invites);
    if changes_switch && !st.runs_channel() {
        return Err(st.refusal());
    }
    // The people who read it only through its public rule (no membership of their own); asked before
    // the change, while the answer is the same under either rule.
    let affected: Vec<Uuid> = if changes_visibility {
        sqlx::query_scalar(
            "SELECT wm.user_id FROM penfii.workspace_members wm
             WHERE wm.workspace_id = $1 AND wm.state = 'ACTIVE'
               AND NOT EXISTS (SELECT 1 FROM penfii.channel_members cm
                               WHERE cm.channel_id = $2 AND cm.user_id = wm.user_id)
               AND ($3::uuid IS NULL OR penfii.in_share_scope($3, $4, wm.user_id))
             ORDER BY wm.user_id",
        )
        .bind(st.row.workspace_id)
        .bind(channel_id)
        .bind(st.row.project_id)
        .bind(st.row.team_id)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    // What a member may do in the channel changes with the switch for members' invitations.
    let members: Vec<Uuid> = if changes_switch {
        sqlx::query_scalar(
            "SELECT user_id FROM penfii.channel_members WHERE channel_id = $1 ORDER BY user_id",
        )
        .bind(channel_id)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    // Whoever lists the channel reads its new name: asked before anything changes, like the people above.
    let named: Vec<Uuid> = if renamed_from.is_some() {
        sqlx::query_scalar(
            "SELECT wm.user_id FROM penfii.workspace_members wm
             WHERE wm.workspace_id = $1 AND wm.state = 'ACTIVE'
               AND (EXISTS (SELECT 1 FROM penfii.channel_members cm
                            WHERE cm.channel_id = $2 AND cm.user_id = wm.user_id)
                    OR ($5 = 'PUBLIC'
                        AND ($3::uuid IS NULL OR penfii.in_share_scope($3, $4, wm.user_id))))
             ORDER BY wm.user_id",
        )
        .bind(st.row.workspace_id)
        .bind(channel_id)
        .bind(st.row.project_id)
        .bind(st.row.team_id)
        .bind(&was)
        .fetch_all(&mut *tx)
        .await?
    } else {
        Vec::new()
    };
    if renamed_from.is_some() {
        sqlx::query("UPDATE penfii.channels SET name = $2 WHERE id = $1")
            .bind(channel_id)
            .bind(name.as_deref())
            .execute(&mut *tx)
            .await?;
    }
    if let Some(visibility) = visibility {
        sqlx::query("UPDATE penfii.channels SET visibility = $2 WHERE id = $1")
            .bind(channel_id)
            .bind(visibility)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(description) = description {
        sqlx::query("UPDATE penfii.channels SET description = $2 WHERE id = $1")
            .bind(channel_id)
            .bind(description)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(allow) = allow_member_invites {
        sqlx::query("UPDATE penfii.channels SET allow_member_invites = $2 WHERE id = $1")
            .bind(channel_id)
            .bind(allow)
            .execute(&mut *tx)
            .await?;
    }
    let channel = load_channel(&mut tx, channel_id, actor_id)
        .await?
        .map(channel_from)
        .ok_or(CoreError::NotFound)?;
    crate::events::emit_simple(
        &mut tx,
        channel.workspace_id,
        "CHANNEL",
        channel_id,
        if visibility.is_some() {
            "channel.visibility_changed"
        } else {
            "channel.updated"
        },
        Some(actor_id),
        serde_json::json!({"visibility": channel.visibility}),
    )
    .await?;
    let can_read = st.can_read();
    if changes_visibility {
        crate::audit::audit(
            &mut tx,
            channel.workspace_id,
            Some(actor_id),
            "channel.visibility_changed",
            "CHANNEL",
            channel_id,
            serde_json::json!({
                "from": was,
                "to": channel.visibility,
                "actorWasMember": st.row.role.is_some(),
                "actorCanRead": can_read,
                "peopleWithoutMembership": affected.len(),
            }),
        )
        .await?;
    }
    if let Some(from) = renamed_from {
        // Who reads the audit log need not be in a private channel: its names are not written there.
        let detail = if was == "PUBLIC" && channel.visibility == "PUBLIC" {
            serde_json::json!({"from": from, "to": channel.name, "actorCanRead": can_read})
        } else {
            serde_json::json!({"actorCanRead": can_read})
        };
        crate::audit::audit(
            &mut tx,
            channel.workspace_id,
            Some(actor_id),
            "channel.renamed",
            "CHANNEL",
            channel_id,
            detail,
        )
        .await?;
    }
    if changes_switch {
        crate::audit::audit(
            &mut tx,
            channel.workspace_id,
            Some(actor_id),
            "channel.allow_member_invites_changed",
            "CHANNEL",
            channel_id,
            serde_json::json!({
                "from": st.row.allow_member_invites,
                "to": allow_member_invites,
                "actorCanRead": can_read,
            }),
        )
        .await?;
    }
    tx.commit().await?;
    // Who had read it by the public rule: closed to them (and their open screens) when it turns private,
    // shown to them when it turns public.
    let mut notices = Vec::new();
    for user_id in affected {
        if channel.visibility == "PRIVATE" {
            notices.push(ChangeNotice::Access { user_id });
        }
        notices.push(ChangeNotice::Space { user_id });
    }
    notices.extend(
        members
            .into_iter()
            .chain(named)
            .map(|user_id| ChangeNotice::Space { user_id }),
    );
    Ok((channel, notices))
}

pub async fn join_channel(
    pool: &PgPool,
    actor_id: Uuid,
    channel_id: Uuid,
) -> Result<Channel, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Conversation(channel_id),
        Some(actor_id),
    )
    .await?;
    let Some(row) = load_channel(&mut tx, channel_id, actor_id).await? else {
        return Err(CoreError::NotFound);
    };
    access::require_member(&mut tx, row.workspace_id, actor_id).await?;
    if row.role.is_some() {
        tx.commit().await?;
        return Ok(channel_from(row));
    }
    if row.visibility != "PUBLIC" {
        return Err(CoreError::NotFound);
    }
    if let Some(project_id) = row.project_id {
        recovery::lock_project_channels(&mut tx, project_id).await?;
    }
    if let Some(project_id) = row.project_id
        && !access::in_share_scope(&mut tx, project_id, row.team_id, actor_id).await?
    {
        return Err(CoreError::NotFound);
    }
    sqlx::query(
        "INSERT INTO penfii.channel_members (channel_id, user_id, role)
         VALUES ($1, $2, 'MEMBER')
         ON CONFLICT DO NOTHING",
    )
    .bind(channel_id)
    .bind(actor_id)
    .execute(&mut *tx)
    .await?;
    let channel = load_channel(&mut tx, channel_id, actor_id)
        .await?
        .map(channel_from)
        .ok_or(CoreError::NotFound)?;
    tx.commit().await?;
    Ok(channel)
}

/// Puts a person into a channel as a MEMBER (the call is repeatable). The people who manage the
/// channel do it, the same as for changing its visibility: its MANAGER, the admin of its Project,
/// and any member when the channel allows member invitations. The person must be in the Workspace
/// and, in a Project's channel, someone the Project's people include; a channel never gives
/// access to what its Project does not.
pub async fn add_channel_member(
    pool: &PgPool,
    actor_id: Uuid,
    channel_id: Uuid,
    user_id: Uuid,
) -> Result<(ChannelMember, Option<ChangeNotice>), CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Conversation(channel_id),
        Some(actor_id),
    )
    .await?;
    let st = standing(&mut tx, actor_id, channel_id).await?;
    // The people who run the channel put people in whether or not they can read it themselves; a
    // member does it only while the channel allows member invitations.
    let member_invites = st.row.allow_member_invites && st.row.role.is_some();
    if !st.runs_channel() && !member_invites {
        return Err(st.refusal());
    }
    // Running a channel is not a way into it: whoever cannot read it does not put themself in.
    if user_id == actor_id && !st.can_read() {
        return Err(CoreError::forbidden(
            "an admin who cannot read the channel cannot add themself",
        ));
    }
    let can_read = st.can_read();
    let Standing { row, access, .. } = st;
    access.require_writable()?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.workspace_members
         WHERE workspace_id = $1 AND user_id = $2 AND state = 'ACTIVE')",
    )
    .bind(row.workspace_id)
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    if !active {
        return Err(CoreError::validation(
            "that person is not a member of the Workspace",
        ));
    }
    if let Some(project_id) = row.project_id {
        recovery::lock_project_channels(&mut tx, project_id).await?;
    }
    if let Some(project_id) = row.project_id
        && !access::in_share_scope(&mut tx, project_id, row.team_id, user_id).await?
    {
        return Err(CoreError::validation(
            "that person does not take part in the Project of this channel",
        ));
    }
    let added = sqlx::query(
        "INSERT INTO penfii.channel_members (channel_id, user_id, role)
         VALUES ($1, $2, 'MEMBER')
         ON CONFLICT DO NOTHING",
    )
    .bind(channel_id)
    .bind(user_id)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if added == 1 {
        crate::events::emit_simple(
            &mut tx,
            row.workspace_id,
            "CHANNEL",
            channel_id,
            "channel.member_added",
            Some(actor_id),
            serde_json::json!({"userId": user_id}),
        )
        .await?;
        crate::audit::audit(
            &mut tx,
            row.workspace_id,
            Some(actor_id),
            "channel.member_added",
            "CHANNEL",
            channel_id,
            serde_json::json!({"userId": user_id, "actorCanRead": can_read}),
        )
        .await?;
    }
    let (display_name, role, joined_at): (String, String, DateTime<Utc>) = sqlx::query_as(
        "SELECT u.display_name, cm.role, cm.joined_at
         FROM penfii.channel_members cm JOIN penfii.users u ON u.id = cm.user_id
         WHERE cm.channel_id = $1 AND cm.user_id = $2",
    )
    .bind(channel_id)
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    // Only a person who was not in the channel has a new sidebar to read.
    let change = (added == 1).then_some(ChangeNotice::Space { user_id });
    Ok((
        ChannelMember {
            user_id,
            display_name,
            role,
            joined_at,
        },
        change,
    ))
}

/// Whether the channel keeps a manager (a person active in the Workspace, whose account is not disabled) once `leaving` is no
/// longer one. The channel's managers are locked first, in a fixed order, so two people who each
/// give up the role at once (leaving, or being made members) cannot leave the channel without one.
async fn other_manager_stays(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    channel_id: Uuid,
    leaving: Uuid,
) -> Result<bool, CoreError> {
    sqlx::query(
        "SELECT user_id FROM penfii.channel_members
         WHERE channel_id = $1 AND role = 'MANAGER' ORDER BY user_id FOR UPDATE",
    )
    .bind(channel_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(sqlx::query_scalar(&format!(
        "SELECT EXISTS (SELECT 1 FROM {m} x WHERE x.channel_id = $1 AND x.user_id <> $2)",
        m = recovery::ACTIVE_CHANNEL_MANAGERS
    ))
    .bind(channel_id)
    .bind(leaving)
    .fetch_one(&mut **tx)
    .await?)
}

/// Makes a member of a private channel its MANAGER or a plain MEMBER again. Who may is who may put
/// people in without the member-invitation switch: the channel's MANAGER and the admin of its
/// Project. The last manager cannot be made a member, so the channel always has someone who runs it.
/// Giving a person the role they already have changes nothing and tells nobody.
pub async fn set_channel_member_role(
    pool: &PgPool,
    actor_id: Uuid,
    channel_id: Uuid,
    user_id: Uuid,
    role: &str,
) -> Result<(ChannelMember, Option<ChangeNotice>), CoreError> {
    if !matches!(role, "MANAGER" | "MEMBER") {
        return Err(CoreError::validation("role must be MANAGER or MEMBER"));
    }
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Conversation(channel_id),
        Some(actor_id),
    )
    .await?;
    let st = standing(&mut tx, actor_id, channel_id).await?;
    if !st.runs_channel() {
        return Err(st.refusal());
    }
    if user_id == actor_id && !st.can_read() {
        return Err(CoreError::forbidden(
            "an admin who cannot read the channel cannot make themself a manager",
        ));
    }
    let can_read = st.can_read();
    let Standing { row, access, .. } = st;
    if row.visibility != "PRIVATE" {
        return Err(CoreError::validation(
            "roles are set in a private channel only",
        ));
    }
    access.require_writable()?;
    let current: Option<(String, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT cm.role, u.display_name, cm.joined_at
         FROM penfii.channel_members cm
         JOIN penfii.channels ch ON ch.id = cm.channel_id
         JOIN penfii.users u ON u.id = cm.user_id
         JOIN penfii.workspace_members wm
           ON wm.workspace_id = $3 AND wm.user_id = cm.user_id AND wm.state = 'ACTIVE'
         WHERE cm.channel_id = $1 AND cm.user_id = $2
           AND (ch.project_id IS NULL OR penfii.in_share_scope(ch.project_id, ch.team_id, cm.user_id))",
    )
    .bind(channel_id)
    .bind(user_id)
    .bind(row.workspace_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((before, display_name, joined_at)) = current else {
        return Err(CoreError::NotFound);
    };
    let member = |role: &str| ChannelMember {
        user_id,
        display_name: display_name.clone(),
        role: role.to_string(),
        joined_at,
    };
    if before == role {
        return Ok((member(role), None));
    }
    if before == "MANAGER" && !other_manager_stays(&mut tx, channel_id, user_id).await? {
        return Err(CoreError::conflict(
            "last_manager",
            "a channel needs at least one manager; make someone else a manager first",
        ));
    }
    let changed = sqlx::query(
        "UPDATE penfii.channel_members SET role = $3 WHERE channel_id = $1 AND user_id = $2",
    )
    .bind(channel_id)
    .bind(user_id)
    .bind(role)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed == 0 {
        // The person left between the read and the write.
        return Err(CoreError::NotFound);
    }
    crate::events::emit_simple(
        &mut tx,
        row.workspace_id,
        "CHANNEL",
        channel_id,
        "channel.member_role_changed",
        Some(actor_id),
        serde_json::json!({"userId": user_id, "role": role, "was": before}),
    )
    .await?;
    crate::audit::audit(
        &mut tx,
        row.workspace_id,
        Some(actor_id),
        "channel.member_role_changed",
        "CHANNEL",
        channel_id,
        serde_json::json!({"userId": user_id, "role": role, "was": before, "actorCanRead": can_read}),
    )
    .await?;
    tx.commit().await?;
    Ok((member(role), Some(ChangeNotice::Space { user_id })))
}

/// A person leaves a private channel, or the people who run it take someone out: its manager and its
/// Project's admin, whether or not they can read it. The last MANAGER stays either way, so a channel
/// is never left without someone who can run it. Public channels are not left here.
/// Returns what the person's open screens must hear: their channel list changed and the sockets
/// they hold on the channel close.
pub async fn leave_channel(
    pool: &PgPool,
    actor_id: Uuid,
    channel_id: Uuid,
    user_id: Uuid,
) -> Result<Vec<ChangeNotice>, CoreError> {
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Conversation(channel_id),
        Some(actor_id),
    )
    .await?;
    let st = standing(&mut tx, actor_id, channel_id).await?;
    let own = user_id == actor_id;
    if own {
        if st.row.role.is_none() {
            return Err(CoreError::NotFound);
        }
    } else if !st.runs_channel() {
        return Err(st.refusal());
    }
    if st.row.visibility != "PRIVATE" {
        return Err(CoreError::validation(if own {
            "only a private channel can be left"
        } else {
            "people are taken out of a private channel only"
        }));
    }
    let can_read = st.can_read();
    let row = st.row;
    // The person's role with effect (a row of someone who lost the Project is none).
    let role: Option<String> = sqlx::query_scalar(&format!(
        "SELECT {role} FROM penfii.channels ch
         LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE ch.id = $1",
        role = access::CHANNEL_ROLE
    ))
    .bind(channel_id)
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    let row_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM penfii.channel_members WHERE channel_id = $1 AND user_id = $2)",
    )
    .bind(channel_id)
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    if !own && !row_exists {
        return Err(CoreError::NotFound);
    }
    if role.as_deref() == Some("MANAGER")
        && !other_manager_stays(&mut tx, channel_id, user_id).await?
    {
        return Err(CoreError::conflict(
            "last_manager",
            if own {
                "the last manager cannot leave; make someone else a manager first"
            } else {
                "the last manager cannot be removed; make someone else a manager first"
            },
        ));
    }
    let removed =
        sqlx::query("DELETE FROM penfii.channel_members WHERE channel_id = $1 AND user_id = $2")
            .bind(channel_id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?
            .rows_affected();
    if removed == 1 {
        let facts = if own {
            serde_json::json!({"userId": user_id, "self": true})
        } else {
            serde_json::json!({"userId": user_id, "reason": "removed", "by": actor_id})
        };
        crate::events::emit_simple(
            &mut tx,
            row.workspace_id,
            "CHANNEL",
            channel_id,
            "channel.member_removed",
            Some(actor_id),
            facts,
        )
        .await?;
        if !own {
            crate::audit::audit(
                &mut tx,
                row.workspace_id,
                Some(actor_id),
                "channel.member_removed",
                "CHANNEL",
                channel_id,
                serde_json::json!({"userId": user_id, "actorCanRead": can_read}),
            )
            .await?;
        }
    }
    tx.commit().await?;
    let mut notices = vec![
        ChangeNotice::Space { user_id },
        ChangeNotice::Access { user_id },
    ];
    if !own {
        notices.push(ChangeNotice::Space { user_id: actor_id });
    }
    Ok(notices)
}

/// The advisory lock name of the DM between these people (sorted, distinct ids) in a Workspace.
pub fn dm_lock_key(workspace_id: Uuid, sorted_user_ids: &[Uuid]) -> String {
    let people: Vec<String> = sorted_user_ids.iter().map(Uuid::to_string).collect();
    format!("penfii.dm:{workspace_id}:{}", people.join(","))
}

pub async fn create_dm(
    pool: &PgPool,
    actor_id: Uuid,
    workspace_id: Uuid,
    user_ids: &[Uuid],
) -> Result<DirectMessage, CoreError> {
    let mut distinct = user_ids.to_vec();
    distinct.sort();
    distinct.dedup();
    if distinct.len() != user_ids.len() {
        return Err(CoreError::validation("userIds must be distinct"));
    }
    if distinct.len() < 2 {
        return Err(CoreError::validation(
            "userIds must include at least 2 distinct users",
        ));
    }
    if !distinct.contains(&actor_id) {
        return Err(CoreError::validation("userIds must include the caller"));
    }
    let mut tx = pool.begin().await?;
    crate::platform::permission_admin_gate(
        &mut tx,
        crate::platform::ChangeOf::Workspace(workspace_id),
        Some(actor_id),
    )
    .await?;
    access::require_member(&mut tx, workspace_id, actor_id).await?;
    let active: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM penfii.workspace_members
         WHERE workspace_id = $1 AND state = 'ACTIVE' AND user_id = ANY($2)",
    )
    .bind(workspace_id)
    .bind(&distinct)
    .fetch_one(&mut *tx)
    .await?;
    if active != i64::try_from(distinct.len()).unwrap_or(i64::MAX) {
        return Err(CoreError::validation(
            "userIds must all be active workspace members",
        ));
    }
    // Two calls for the same people at the same time both saw "no DM yet" and each made one. The
    // lock is per Workspace and set of people, held to the end of the transaction, so the second
    // call waits and then finds the first one's DM.
    crate::locks::direct_message(&mut tx, dm_lock_key(workspace_id, &distinct)).await?;
    let member_count = i64::try_from(distinct.len()).unwrap_or(i64::MAX);
    let existing: Option<(Uuid, DateTime<Utc>, i64, i64)> =
        sqlx::query_as::<_, (Uuid, DateTime<Utc>, i64, i64)>(
            "SELECT c.id, c.created_at, c.last_message_seq, c.last_change_seq
         FROM penfii.conversations c
         WHERE c.workspace_id = $1
           AND c.kind = 'DM'
           AND (SELECT count(*) FROM penfii.dm_members m WHERE m.conversation_id = c.id) = $2
           AND (
             SELECT count(*) FROM penfii.dm_members m
             WHERE m.conversation_id = c.id AND m.user_id = ANY($3)
           ) = $2
         ORDER BY c.created_at, c.id
         LIMIT 1",
        )
        .bind(workspace_id)
        .bind(member_count)
        .bind(&distinct)
        .fetch_optional(&mut *tx)
        .await?;
    if let Some((id, created_at, last_message_seq, last_change_seq)) = existing {
        tx.commit().await?;
        return Ok(DirectMessage {
            id,
            workspace_id,
            user_ids: distinct,
            created_at,
            last_message_seq,
            last_change_seq,
            peers: Vec::new(),
            last_message_preview: None,
            last_message_at: None,
            unread_count: 0,
        });
    }
    let id = Uuid::new_v4();
    let created_at: DateTime<Utc> = sqlx::query_scalar(
        "INSERT INTO penfii.conversations (id, workspace_id, kind)
         VALUES ($1, $2, 'DM')
         RETURNING created_at",
    )
    .bind(id)
    .bind(workspace_id)
    .fetch_one(&mut *tx)
    .await?;
    for user_id in &distinct {
        sqlx::query("INSERT INTO penfii.dm_members (conversation_id, user_id) VALUES ($1, $2)")
            .bind(id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(DirectMessage {
        id,
        workspace_id,
        user_ids: distinct,
        created_at,
        last_message_seq: 0,
        last_change_seq: 0,
        peers: Vec::new(),
        last_message_preview: None,
        last_message_at: None,
        unread_count: 0,
    })
}

pub(crate) async fn require_thread_root(
    conn: &mut PgConnection,
    user_id: Uuid,
    root_id: Uuid,
) -> Result<ConvAccess, CoreError> {
    let row = sqlx::query_as::<_, (Uuid, Option<Uuid>)>(
        "SELECT conversation_id, thread_root_id FROM penfii.messages WHERE id = $1",
    )
    .bind(root_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((conversation_id, thread_root)) = row else {
        return Err(CoreError::NotFound);
    };
    if thread_root.is_some() {
        return Err(CoreError::NotFound);
    }
    access::require_read(conn, user_id, conversation_id).await
}

async fn load_channel(
    conn: &mut PgConnection,
    channel_id: Uuid,
    user_id: Uuid,
) -> Result<Option<ChannelRow>, CoreError> {
    let row = sqlx::query_as::<_, ChannelRow>(&format!(
        "SELECT ch.id, c.workspace_id, ch.name, ch.description, ch.topic, ch.visibility,
                ch.team_id, ch.project_id, ch.allow_member_invites, ch.archived_at, ch.archived_by,
                {role} AS role
         FROM penfii.channels ch
         JOIN penfii.conversations c ON c.id = ch.id
         LEFT JOIN penfii.channel_members cm
            ON cm.channel_id = ch.id AND cm.user_id = $2
         WHERE ch.id = $1 AND ch.trashed_at IS NULL",
        role = access::CHANNEL_ROLE
    ))
    .bind(channel_id)
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row)
}

fn channel_from(row: ChannelRow) -> Channel {
    Channel {
        id: row.id,
        workspace_id: row.workspace_id,
        name: row.name,
        description: row.description,
        topic: row.topic,
        visibility: row.visibility,
        team_id: row.team_id,
        project_id: row.project_id,
        allow_member_invites: row.allow_member_invites,
        archived_at: row.archived_at,
        archived_by: row.archived_by,
        role: row.role,
        unread_count: 0,
    }
}

fn conversation_from(
    access: ConvAccess,
    channel: Option<Channel>,
    member_ids: Vec<Uuid>,
    read: ReadState,
) -> Conversation {
    Conversation {
        id: access.id,
        workspace_id: access.workspace_id,
        kind: access.kind,
        last_message_seq: access.last_message_seq,
        last_change_seq: access.last_change_seq,
        replay_floor_seq: access.replay_floor_seq,
        created_at: access.created_at,
        channel,
        member_ids,
        read,
    }
}
