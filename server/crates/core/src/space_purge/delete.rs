//! The rows of everything that goes with a Project or a channel.

use penfii_contracts::SpacePurgeCounts;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::erasure;
use crate::error::CoreError;
use crate::platform::ChangeNotice;

async fn ids(conn: &mut PgConnection, sql: &str, bind: &[Uuid]) -> Result<Vec<Uuid>, CoreError> {
    Ok(sqlx::query_scalar(sql)
        .bind(bind)
        .fetch_all(&mut *conn)
        .await?)
}

async fn run(conn: &mut PgConnection, sql: &str, bind: &[Uuid]) -> Result<u64, CoreError> {
    Ok(sqlx::query(sql)
        .bind(bind)
        .execute(&mut *conn)
        .await?
        .rows_affected())
}

/// One domain event per target, written set-based; the search index and the live sockets read them and find the rows gone.
pub(super) async fn bulk_events(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    target_kind: &str,
    kind: &str,
    targets: &[Uuid],
    actor: Option<Uuid>,
) -> Result<(), CoreError> {
    for chunk in targets.chunks(5000) {
        sqlx::query(
            "WITH event AS (
                INSERT INTO penfii.domain_events
                    (event_id, workspace_id, target_kind, target_id, target_version, event_kind, actor_kind, actor_user_id,
                     initiated_by_user_id, command_id, schema_version, facts, security_context)
                SELECT gen_random_uuid(), $1, $2, t, NULL, $3, CASE WHEN $4::uuid IS NULL THEN 'SYSTEM' ELSE 'USER' END, $4, $4,
                       gen_random_uuid(), 1, '{}'::jsonb, '{}'::jsonb
                FROM unnest($5::uuid[]) AS t
                RETURNING event_id, seq
             )
             INSERT INTO penfii.outbox(event_id, seq) SELECT event_id, seq FROM event",
        )
        .bind(workspace_id)
        .bind(target_kind)
        .bind(kind)
        .bind(actor)
        .bind(chunk)
        .execute(&mut *conn)
        .await?;
    }
    Ok(())
}

/// The channels and their messages: what goes of a channel, by id.
pub(super) async fn channel_targets(
    conn: &mut PgConnection,
    channel_ids: &[Uuid],
) -> Result<Vec<Uuid>, CoreError> {
    let mut all = ids(
        conn,
        "SELECT id FROM penfii.messages WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    all.extend_from_slice(channel_ids);
    Ok(all)
}

/// Everything that goes with a Project, by id, other than its Tickets: its channels and messages, the Docs shared with
/// it alone, comments, and what is planned or set up in it. The derived copies of all of them are erased together.
async fn project_targets(
    conn: &mut PgConnection,
    project_id: Uuid,
    channel_ids: &[Uuid],
    ticket_ids: &[Uuid],
    doc_ids: &[Uuid],
) -> Result<Vec<Uuid>, CoreError> {
    let mut all = channel_targets(conn, channel_ids).await?;
    all.push(project_id);
    all.extend_from_slice(doc_ids);
    for (sql, bind) in [
        (
            "SELECT id FROM penfii.ticket_comments WHERE ticket_id = ANY($1)",
            ticket_ids,
        ),
        (
            "SELECT id FROM penfii.doc_comments WHERE page_id = ANY($1)",
            doc_ids,
        ),
    ] {
        all.extend(ids(conn, sql, bind).await?);
    }
    for table in [
        "sprints",
        "milestones",
        "automation_rules",
        "project_views",
        "labels",
        "label_groups",
        "workflow_statuses",
        "ticket_templates",
        "ticket_types",
    ] {
        let sql = format!("SELECT id FROM penfii.{table} WHERE project_id = ANY($1)");
        all.extend(ids(conn, &sql, &[project_id]).await?);
    }
    Ok(all)
}

/// A person's own references to deleted things.
async fn drop_personal(
    conn: &mut PgConnection,
    favorite_kind: &str,
    subscription_kind: Option<&str>,
    recent_kind: Option<&str>,
    later_kind: Option<&str>,
    targets: &[Uuid],
) -> Result<(), CoreError> {
    if targets.is_empty() {
        return Ok(());
    }
    sqlx::query("DELETE FROM penfii.favorites WHERE kind = $1 AND target_id = ANY($2)")
        .bind(favorite_kind)
        .bind(targets)
        .execute(&mut *conn)
        .await?;
    if let Some(kind) = subscription_kind {
        sqlx::query(
            "DELETE FROM penfii.subscriptions WHERE target_kind = $1 AND target_id = ANY($2)",
        )
        .bind(kind)
        .bind(targets)
        .execute(&mut *conn)
        .await?;
    }
    if let Some(kind) = recent_kind {
        sqlx::query("DELETE FROM penfii.recent_visits WHERE kind = $1 AND target_id = ANY($2)")
            .bind(kind)
            .bind(targets)
            .execute(&mut *conn)
            .await?;
    }
    if let Some(kind) = later_kind {
        sqlx::query("DELETE FROM penfii.later_items WHERE kind = $1 AND target_id = ANY($2)")
            .bind(kind)
            .bind(targets)
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// What the other Projects hold of the Tickets that go. A Project that stays may be archived or in the trash, where the
/// write guard refuses every write: each is named to it in turn. The deletion takes one change number in each: readers of
/// it that were up to date read again as well, and the number of a deleted change is not given again.
async fn leave_other_projects(
    tx: &mut PgConnection,
    others: &[Uuid],
    ticket_ids: &[Uuid],
    notices: &mut Vec<ChangeNotice>,
) -> Result<(), CoreError> {
    let floors: Vec<(Uuid, i64)> = sqlx::query_as(
        "UPDATE penfii.projects p
         SET change_floor = greatest(p.change_floor, (SELECT max(change_seq) FROM penfii.project_ticket_changes WHERE project_id = p.id)) + 1
         WHERE p.id = ANY($1) RETURNING p.id, p.change_floor",
    )
    .bind(others)
    .fetch_all(&mut *tx)
    .await?;
    for (project_id, floor) in floors {
        erasure::allow_closed_project(tx, project_id).await?;
        for sql in [
            "DELETE FROM penfii.ticket_mirrors WHERE project_id = $1 AND ticket_id = ANY($2)",
            "DELETE FROM penfii.project_pins WHERE project_id = $1 AND ticket_id = ANY($2)",
            "DELETE FROM penfii.ticket_dependencies WHERE project_id = $1 AND (predecessor_id = ANY($2) OR successor_id = ANY($2))",
            "DELETE FROM penfii.dependency_waiver_history WHERE project_id = $1 AND (predecessor_id = ANY($2) OR successor_id = ANY($2))",
        ] {
            sqlx::query(sql)
                .bind(project_id)
                .bind(ticket_ids)
                .execute(&mut *tx)
                .await?;
        }
        // Boards that show a Ticket of the deleted Project look again.
        notices.push(ChangeNotice::Project {
            project_id,
            change_seq: Some(floor),
            write_id: None,
        });
    }
    Ok(())
}

/// A whole Project, inside the transaction that holds its locks and those of `others`, the Projects that lose rows with
/// it. Returns what was removed.
pub(super) async fn delete_project(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    others: &[Uuid],
    notices: &mut Vec<ChangeNotice>,
) -> Result<SpacePurgeCounts, CoreError> {
    let pid = [project_id];
    let channel_ids = ids(
        tx,
        "SELECT id FROM penfii.channels WHERE project_id = ANY($1)",
        &pid,
    )
    .await?;
    let ticket_ids = ids(
        tx,
        "SELECT id FROM penfii.tickets WHERE project_id = ANY($1)",
        &pid,
    )
    .await?;
    let doc_ids = ids(
        tx,
        "SELECT id FROM penfii.doc_pages WHERE scope_project_id = ANY($1)",
        &pid,
    )
    .await?;
    leave_other_projects(tx, others, &ticket_ids, notices).await?;
    erasure::allow_closed_project(tx, project_id).await?;

    // Before anything goes: the copies are found through the rows.
    let targets = project_targets(tx, project_id, &channel_ids, &ticket_ids, &doc_ids).await?;
    erasure::erase_copies(tx, workspace_id, &ticket_ids, &targets).await?;

    // Channels first: their messages and files (the Tickets made in them are deleted with the Project below).
    let mut counts = delete_channels(tx, workspace_id, &channel_ids, &mut Vec::new()).await?;
    counts.docs = delete_docs(tx, workspace_id, project_id, &doc_ids).await?;
    counts.tickets =
        delete_tickets(tx, workspace_id, project_id, &ticket_ids, &mut counts.files).await?;
    delete_project_rows(tx, workspace_id, project_id).await?;
    Ok(counts)
}

/// Channels (all of one Project, or one on its own): messages and what hangs on them, memberships, webhooks, and the
/// references to them. A Ticket of another Project that was made in a channel keeps existing without its channel.
pub(super) async fn delete_channels(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    channel_ids: &[Uuid],
    _notices: &mut Vec<ChangeNotice>,
) -> Result<SpacePurgeCounts, CoreError> {
    let mut counts = SpacePurgeCounts {
        channels: channel_ids.len() as i64,
        ..Default::default()
    };
    if channel_ids.is_empty() {
        return Ok(counts);
    }
    let message_ids = ids(
        tx,
        "SELECT id FROM penfii.messages WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    counts.messages = message_ids.len() as i64;
    let mut files: Vec<Uuid> = Vec::new();
    for chunk in message_ids.chunks(20_000) {
        files.extend(
            ids(
                tx,
                "DELETE FROM penfii.message_attachments WHERE message_id = ANY($1) RETURNING file_id",
                chunk,
            )
            .await?,
        );
        files.extend(
            ids(
                tx,
                "DELETE FROM penfii.message_version_files WHERE message_id = ANY($1) RETURNING file_id",
                chunk,
            )
            .await?,
        );
    }
    run(
        tx,
        "DELETE FROM penfii.conversation_changes WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    for chunk in message_ids.chunks(20_000) {
        run(
            tx,
            "DELETE FROM penfii.message_mentions WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.message_reactions WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.message_versions WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.thread_reads WHERE thread_root_id = ANY($1)",
            chunk,
        )
        .await?;
        run(
            tx,
            "DELETE FROM penfii.ticket_origins WHERE message_id = ANY($1)",
            chunk,
        )
        .await?;
    }
    run(
        tx,
        "DELETE FROM penfii.ticket_origins WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    // Messages refer to each other (thread root, reply): one statement removes them all.
    run(
        tx,
        "DELETE FROM penfii.messages WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.conversation_reads WHERE conversation_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_members WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_mutes WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_group_grants WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channel_content_auditors WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.webhook_post_windows WHERE webhook_id IN (SELECT id FROM penfii.webhooks WHERE channel_id = ANY($1))",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.webhooks WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    // Work that stays: its channel is gone, and so is the mark of where it was made.
    run(
        tx,
        "UPDATE penfii.tickets SET channel_id = NULL WHERE channel_id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(tx, "UPDATE penfii.activity_entries SET origin_channel_id = NULL WHERE origin_channel_id = ANY($1)", channel_ids).await?;
    drop_personal(tx, "CHANNEL", None, Some("CONVERSATION"), None, channel_ids).await?;
    drop_personal(
        tx,
        "MESSAGE",
        Some("THREAD"),
        None,
        Some("MESSAGE"),
        &message_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_page_targets WHERE target_kind = 'MESSAGE' AND target_id = ANY($1)",
        &message_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.channels WHERE id = ANY($1)",
        channel_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.conversations WHERE id = ANY($1)",
        channel_ids,
    )
    .await?;
    counts.files = crate::files::retire_unreferenced(tx, &files).await?;
    bulk_events(
        tx,
        workspace_id,
        "MESSAGE",
        "message.purged",
        &message_ids,
        None,
    )
    .await?;
    bulk_events(
        tx,
        workspace_id,
        "CHANNEL",
        "channel.purged",
        channel_ids,
        None,
    )
    .await?;
    Ok(counts)
}

/// The Docs that were shared with the Project alone, with their comments, versions and files. A Doc shared beyond the
/// Project stays and only loses its place under it; its sub-pages that stay move up to the nearest page that stays.
async fn delete_docs(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    doc_ids: &[Uuid],
) -> Result<i64, CoreError> {
    // Docs that stay: out from under the Project and from under pages that go.
    if !doc_ids.is_empty() {
        sqlx::query(
            "WITH RECURSIVE up(doc, anc) AS (
                 SELECT p.id, p.parent_id FROM penfii.doc_pages p
                 WHERE p.parent_id = ANY($1) AND NOT (p.id = ANY($1))
                 UNION ALL
                 SELECT up.doc, a.parent_id FROM up JOIN penfii.doc_pages a ON a.id = up.anc AND a.id = ANY($1)
             )
             UPDATE penfii.doc_pages d
             SET parent_id = (SELECT up.anc FROM up WHERE up.doc = d.id AND (up.anc IS NULL OR NOT (up.anc = ANY($1))) LIMIT 1)
             WHERE d.id IN (SELECT doc FROM up)",
        )
        .bind(doc_ids)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "UPDATE penfii.doc_pages SET project_id = NULL WHERE project_id = $1 AND NOT (id = ANY($2))",
    )
    .bind(project_id)
    .bind(doc_ids)
    .execute(&mut *tx)
    .await?;
    // A pin of a Doc that stays in another Project's list is that Project's own business; a pin in this Project goes below.
    if doc_ids.is_empty() {
        return Ok(0);
    }
    let mut files: Vec<Uuid> = Vec::new();
    files.extend(
        ids(
            tx,
            "SELECT file_id FROM penfii.doc_page_files WHERE page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    files.extend(
        ids(
            tx,
            "SELECT file_id FROM penfii.doc_version_files WHERE page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    files.extend(
        ids(
            tx,
            "SELECT rf.file_id FROM penfii.doc_record_files rf
             JOIN penfii.doc_records r ON r.id = rf.record_id WHERE r.page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    files.extend(
        ids(
            tx,
            "SELECT cf.file_id FROM penfii.doc_comment_files cf
             JOIN penfii.doc_comments c ON c.id = cf.comment_id WHERE c.page_id = ANY($1)",
            doc_ids,
        )
        .await?,
    );
    run(tx, "DELETE FROM penfii.doc_comment_files WHERE comment_id IN (SELECT id FROM penfii.doc_comments WHERE page_id = ANY($1))", doc_ids).await?;
    run(
        tx,
        "DELETE FROM penfii.doc_comments WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_version_files WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_versions WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_records WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    // The collaboration tables of the old live co-editing are dropped by the last step of `admin-cli migrate`
    // (`markdown_migration::drop_legacy_columns`), on a new installation as on an upgraded one; they are only there
    // until that step has run. A statement on a missing table would abort the whole deletion (500 on the NAS for every
    // Project with a Doc), so each runs only when its table is there, as `docs::trash` erases a page.
    for table in ["doc_collab_updates", "doc_collab_state"] {
        let there: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
            .bind(format!("penfii.{table}"))
            .fetch_one(&mut *tx)
            .await?;
        if there {
            run(
                tx,
                &format!("DELETE FROM penfii.{table} WHERE page_id = ANY($1)"),
                doc_ids,
            )
            .await?;
        }
    }
    run(
        tx,
        "DELETE FROM penfii.doc_page_files WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_page_participants WHERE page_id = ANY($1)",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_page_targets WHERE page_id = ANY($1) OR (target_kind = 'DOC' AND target_id = ANY($1))",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.doc_backrefs WHERE target_doc_id = ANY($1) OR (source_kind = 'DOC' AND source_id = ANY($1))",
        doc_ids,
    )
    .await?;
    run(
        tx,
        "DELETE FROM penfii.project_pins WHERE doc_id = ANY($1)",
        doc_ids,
    )
    .await?;
    drop_personal(tx, "DOC", None, Some("DOC"), None, doc_ids).await?;
    run(
        tx,
        "DELETE FROM penfii.doc_pages WHERE id = ANY($1)",
        doc_ids,
    )
    .await?;
    crate::files::retire_unreferenced(tx, &files).await?;
    bulk_events(tx, workspace_id, "DOC", "doc.deleted", doc_ids, None).await?;
    Ok(doc_ids.len() as i64)
}

/// The Project's Tickets and everything that hangs on them. Tickets moved to another Project are not the Project's any
/// more and are not touched; a link between them and the deleted work is.
async fn delete_tickets(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
    ticket_ids: &[Uuid],
    files_count: &mut i64,
) -> Result<i64, CoreError> {
    if ticket_ids.is_empty() {
        return Ok(0);
    }
    for chunk in ticket_ids.chunks(20_000) {
        let files = ids(
            tx,
            "DELETE FROM penfii.ticket_attachments WHERE ticket_id = ANY($1) RETURNING file_id",
            chunk,
        )
        .await?;
        *files_count += crate::files::retire_unreferenced(tx, &files).await?;
        for sql in [
            "DELETE FROM penfii.ticket_comments WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_revisions WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_labels WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_milestones WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_schedules WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_mirrors WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_origins WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_copies WHERE ticket_id = ANY($1) OR source_ticket_id = ANY($1)",
            "DELETE FROM penfii.ticket_key_aliases WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.dependency_waiver_history WHERE predecessor_id = ANY($1) OR successor_id = ANY($1)",
            "DELETE FROM penfii.ticket_dependencies WHERE predecessor_id = ANY($1) OR successor_id = ANY($1)",
            "DELETE FROM penfii.project_pins WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.project_ticket_changes WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.project_ticket_order WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.sprint_assignments WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.sprint_baseline_tickets WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.activity_entries WHERE ticket_id = ANY($1)",
            "DELETE FROM penfii.doc_page_targets WHERE target_kind = 'TICKET' AND target_id = ANY($1)",
            "DELETE FROM penfii.doc_backrefs WHERE source_kind = 'TICKET' AND source_id = ANY($1)",
            "DELETE FROM penfii.automation_run_steps WHERE target_ticket_id = ANY($1)",
        ] {
            run(tx, sql, chunk).await?;
        }
        drop_personal(
            tx,
            "TICKET",
            Some("TICKET"),
            Some("TICKET"),
            Some("TICKET"),
            chunk,
        )
        .await?;
    }
    // Tickets that stay and had one of these as their parent (they cannot, across Projects; the database allows it).
    sqlx::query(
        "UPDATE penfii.tickets SET parent_id = NULL WHERE parent_id = ANY($1) AND project_id <> $2",
    )
    .bind(ticket_ids)
    .bind(project_id)
    .execute(&mut *tx)
    .await?;
    // Parents and children are deleted by one statement per project, so the parent link does not stand in the way.
    sqlx::query("DELETE FROM penfii.tickets WHERE project_id = $1")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    bulk_events(
        tx,
        workspace_id,
        "TICKET",
        "ticket.purged",
        ticket_ids,
        None,
    )
    .await?;
    Ok(ticket_ids.len() as i64)
}

/// The Project's own rows, in the order the foreign keys allow.
async fn delete_project_rows(
    tx: &mut PgConnection,
    workspace_id: Uuid,
    project_id: Uuid,
) -> Result<(), CoreError> {
    let pid = [project_id];
    // Automation rules, their versions, approvals, runs and schedules refer to each other in a ring.
    run(
        tx,
        "UPDATE penfii.automation_rules SET active_version_id = NULL, approval_id = NULL WHERE project_id = ANY($1)",
        &pid,
    )
    .await?;
    for sql in [
        "DELETE FROM penfii.automation_run_steps WHERE run_id IN
            (SELECT r.id FROM penfii.automation_runs r JOIN penfii.automation_rules a ON a.id = r.rule_id WHERE a.project_id = ANY($1))",
        "DELETE FROM penfii.automation_runs WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_schedules WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_approvals WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_rule_versions WHERE rule_id IN (SELECT id FROM penfii.automation_rules WHERE project_id = ANY($1))",
        "DELETE FROM penfii.automation_rules WHERE project_id = ANY($1)",
        // Sprints and what was recorded for them.
        "DELETE FROM penfii.sprint_assignments WHERE sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))
            OR carried_to_sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))
            OR carried_from_sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))",
        "DELETE FROM penfii.sprint_baseline_tickets WHERE sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))",
        "DELETE FROM penfii.sprint_baselines WHERE sprint_id IN (SELECT id FROM penfii.sprints WHERE project_id = ANY($1))",
        "DELETE FROM penfii.sprint_archive_schedules WHERE project_id = ANY($1)",
        "DELETE FROM penfii.sprints WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_milestones WHERE milestone_id IN (SELECT id FROM penfii.milestones WHERE project_id = ANY($1))",
        "DELETE FROM penfii.milestones WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_labels WHERE label_id IN (SELECT id FROM penfii.labels WHERE project_id = ANY($1))",
        "DELETE FROM penfii.labels WHERE project_id = ANY($1)",
        "DELETE FROM penfii.label_groups WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_templates WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_types WHERE project_id = ANY($1)",
        // Placements of other Projects' Tickets on this Project's boards: the placement goes, the Ticket stays where it is.
        "DELETE FROM penfii.ticket_mirrors WHERE project_id = ANY($1)",
        "DELETE FROM penfii.ticket_dependencies WHERE project_id = ANY($1)",
        "DELETE FROM penfii.dependency_waiver_history WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_pins WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_ticket_changes WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_ticket_order WHERE project_id = ANY($1)",
        "DELETE FROM penfii.favorites WHERE kind = 'VIEW' AND target_id IN (SELECT id FROM penfii.project_views WHERE project_id = ANY($1))",
        "DELETE FROM penfii.project_views WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_calendars WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflow_status_history WHERE status_id IN (SELECT id FROM penfii.workflow_statuses WHERE project_id = ANY($1))",
        "DELETE FROM penfii.workflow_transitions WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflow_drafts WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflow_statuses WHERE project_id = ANY($1)",
        "DELETE FROM penfii.workflows WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_user_grants WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_group_grants WHERE project_id = ANY($1)",
        "DELETE FROM penfii.project_teams WHERE project_id = ANY($1)",
        // The old key of a Ticket that moved out of this Project no longer leads anywhere.
        "DELETE FROM penfii.ticket_key_aliases WHERE from_project_id = ANY($1)",
        "UPDATE penfii.activity_entries SET origin_project_id = NULL WHERE origin_project_id = ANY($1)",
    ] {
        run(tx, sql, &pid).await?;
    }
    drop_personal(tx, "PROJECT", Some("PROJECT"), Some("PROJECT"), None, &pid).await?;
    run(tx, "DELETE FROM penfii.projects WHERE id = ANY($1)", &pid).await?;
    bulk_events(tx, workspace_id, "PROJECT", "project.purged", &pid, None).await?;
    Ok(())
}
