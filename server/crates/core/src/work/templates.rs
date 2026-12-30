//! Ticket templates (PFI-150): defaults a person may start a new Ticket from.
//!
//! A template belongs to one Project. Everyone who may create Tickets there reads the Project's templates; a Project
//! admin writes them. Creating a Ticket never applies a template on the server: a client reads one and sends an
//! ordinary create request, so a Ticket made from a template is checked by the same rules as any other. A template is
//! checked when it is saved against what a new Ticket may be given now, and each reader is told which of its values
//! they could not use today (a retired label, an assignee who left the Project, a group that became single-choice).

use penfii_contracts::{TicketTemplate, TicketTemplateProblem};
use serde_json::json;
use sqlx::postgres::PgRow;
use sqlx::{PgConnection, PgPool, Row};
use uuid::Uuid;

use super::TITLE_MAX_CHARS;
use super::label_groups;
use super::tickets::{BODY_MAX_BYTES, assignee_problem, validate_labels_plain, validate_type};
use crate::error::CoreError;
use crate::project_role::{can_collaborate, can_manage, require_project_role};
use crate::restricted::{self, Body};
use crate::work::plan_fields::{self, EstimateInput};

/// The most templates one Project keeps. A list is read whole by the create form, and a menu of more is not a menu.
pub const MAX_TEMPLATES_PER_PROJECT: i64 = 50;

const NAME_MAX_CHARS: usize = 80;
const SUMMARY_MAX_CHARS: usize = 200;
const COLUMNS: &str = "id,project_id,name,summary,title,description_md,type_id,priority,assignee_id,label_ids,estimate_value,is_default,version,created_by,created_at,updated_at";

#[derive(Debug, Clone, Default)]
pub struct TemplateInput {
    pub name: String,
    pub summary: String,
    pub title: String,
    pub description_md: String,
    pub type_id: Option<Uuid>,
    pub priority: Option<String>,
    pub assignee_id: Option<Uuid>,
    pub label_ids: Vec<Uuid>,
    pub estimate: Option<String>,
    pub is_default: bool,
}

/// What a change leaves as it is (`None`) and what it sets; for a value that may be cleared `Some(None)` clears it.
#[derive(Debug, Clone, Default)]
pub struct TemplateUpdate {
    pub name: Option<String>,
    pub summary: Option<String>,
    pub title: Option<String>,
    pub description_md: Option<String>,
    pub type_id: Option<Option<Uuid>>,
    pub priority: Option<Option<String>>,
    pub assignee_id: Option<Option<Uuid>>,
    pub label_ids: Option<Vec<Uuid>>,
    pub estimate: Option<Option<String>>,
    pub is_default: Option<bool>,
}

fn version_conflict(current: i64) -> CoreError {
    CoreError::stale(
        "version_conflict",
        "the template changed since you opened it",
        "currentVersion",
        current,
    )
}

fn is_unique(error: &sqlx::Error) -> bool {
    matches!(error, sqlx::Error::Database(db) if db.is_unique_violation())
}

fn name_taken() -> CoreError {
    CoreError::conflict(
        "ticket_template_name_taken",
        "a template with this name already exists in the Project",
    )
}

fn clean_name(name: &str) -> Result<String, CoreError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > NAME_MAX_CHARS {
        return Err(CoreError::validation(
            "template name must be 1..80 characters",
        ));
    }
    Ok(name.to_owned())
}

fn clean_summary(summary: &str) -> Result<String, CoreError> {
    let summary = summary.trim();
    if summary.chars().count() > SUMMARY_MAX_CHARS {
        return Err(CoreError::validation(
            "template summary must be at most 200 characters",
        ));
    }
    if summary.chars().any(|c| c == '\n' || c == '\r' || c == '\0') {
        return Err(CoreError::validation("template summary must be one line"));
    }
    Ok(summary.to_owned())
}

/// The title to start from. It is kept as written, a trailing space included ("[Bug] " is a start the writer goes on
/// from); a blank one fills nothing, and the Ticket's own title rules (trimmed, 1..300) apply when it is created.
fn clean_title(title: &str) -> Result<String, CoreError> {
    if title.trim().is_empty() {
        return Ok(String::new());
    }
    let title = title.trim_start();
    if title.chars().count() > TITLE_MAX_CHARS {
        return Err(CoreError::validation(format!(
            "title must be at most {TITLE_MAX_CHARS} characters"
        )));
    }
    if title.contains('\0') {
        return Err(CoreError::validation("title must not contain NUL"));
    }
    Ok(title.to_owned())
}

fn row_template(row: &PgRow) -> Result<TicketTemplate, sqlx::Error> {
    Ok(TicketTemplate {
        id: row.try_get("id")?,
        project_id: row.try_get("project_id")?,
        name: row.try_get("name")?,
        summary: row.try_get("summary")?,
        title: row.try_get("title")?,
        description_md: row.try_get("description_md")?,
        type_id: row.try_get("type_id")?,
        priority: row.try_get("priority")?,
        assignee_id: row.try_get("assignee_id")?,
        label_ids: row.try_get("label_ids")?,
        estimate: row.try_get("estimate_value")?,
        is_default: row.try_get("is_default")?,
        version: row.try_get("version")?,
        created_by: row.try_get("created_by")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        unavailable: Vec::new(),
    })
}

/// The template as `actor` reads it: references they cannot read are hidden behind tokens of this version, and the
/// values that cannot be applied today are listed.
async fn present(
    conn: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    mut template: TicketTemplate,
) -> Result<TicketTemplate, CoreError> {
    template.description_md = restricted::viewer_text(
        conn,
        actor,
        Body::new("ticket_template", template.id, template.version),
        &template.description_md,
    )
    .await?;
    template.unavailable = unavailable(conn, workspace, &template).await?;
    Ok(template)
}

async fn unavailable(
    conn: &mut PgConnection,
    workspace: Uuid,
    template: &TicketTemplate,
) -> Result<Vec<TicketTemplateProblem>, CoreError> {
    let project_id = template.project_id;
    let mut problems = Vec::new();
    if let Some(type_id) = template.type_id
        && validate_type(conn, project_id, Some(type_id))
            .await
            .is_err()
    {
        problems.push(TicketTemplateProblem {
            field: "typeId".into(),
            code: "type_unavailable".into(),
            label_ids: Vec::new(),
            group_name: None,
        });
    }
    if let Some(assignee) = template.assignee_id
        && assignee_problem(conn, workspace, project_id, None, assignee, true)
            .await?
            .is_some()
    {
        problems.push(TicketTemplateProblem {
            field: "assigneeId".into(),
            code: "assignee_unavailable".into(),
            label_ids: Vec::new(),
            group_name: None,
        });
    }
    if !template.label_ids.is_empty() {
        let live: Vec<Uuid> = sqlx::query_scalar(
            "SELECT id FROM penfii.labels WHERE project_id=$1 AND id=ANY($2) AND retired_at IS NULL",
        )
        .bind(project_id)
        .bind(&template.label_ids)
        .fetch_all(&mut *conn)
        .await?;
        let gone: Vec<Uuid> = template
            .label_ids
            .iter()
            .copied()
            .filter(|id| !live.contains(id))
            .collect();
        if !gone.is_empty() {
            problems.push(TicketTemplateProblem {
                field: "labelIds".into(),
                code: "labels_unavailable".into(),
                label_ids: gone,
                group_name: None,
            });
        }
        for violation in label_groups::single_violations(conn, project_id, &live).await? {
            problems.push(TicketTemplateProblem {
                field: "labelIds".into(),
                code: "label_group_single".into(),
                label_ids: violation.label_ids,
                group_name: Some(violation.group_name),
            });
        }
    }
    if template.estimate.is_some() {
        let estimable = plan_fields::resolve_estimate(
            conn,
            project_id,
            "TASK",
            template
                .estimate
                .clone()
                .map(|value| EstimateInput { value, unit: None }),
        )
        .await
        .is_ok();
        if !estimable {
            problems.push(TicketTemplateProblem {
                field: "estimate".into(),
                code: "estimate_unavailable".into(),
                label_ids: Vec::new(),
                group_name: None,
            });
        }
    }
    Ok(problems)
}

/// The values of a template, checked as a new Ticket's would be and stored.
struct Checked {
    name: String,
    summary: String,
    title: String,
    description_md: String,
    type_id: Option<Uuid>,
    priority: Option<String>,
    assignee_id: Option<Uuid>,
    label_ids: Vec<Uuid>,
    estimate: Option<String>,
}

#[allow(clippy::too_many_arguments)]
async fn check_values(
    tx: &mut PgConnection,
    actor: Uuid,
    workspace: Uuid,
    project_id: Uuid,
    stored: Option<(Body, &str)>,
    name: &str,
    summary: &str,
    title: &str,
    description_md: &str,
    type_id: Option<Uuid>,
    priority: Option<String>,
    assignee_id: Option<Uuid>,
    label_ids: Vec<Uuid>,
    estimate: Option<String>,
) -> Result<Checked, CoreError> {
    let name = clean_name(name)?;
    let summary = clean_summary(summary)?;
    let title = clean_title(title)?;
    if let Some(priority) = priority.as_deref()
        && !matches!(priority, "LOW" | "MEDIUM" | "HIGH" | "URGENT")
    {
        return Err(CoreError::validation(
            "priority must be LOW, MEDIUM, HIGH or URGENT",
        ));
    }
    // The text follows what a new Ticket's description follows: references the writer cannot read are refused (a
    // hidden one they were shown comes back as stored), and a template carries no files, so a file link or an image
    // becomes its label.
    let restored = restricted::restore(tx, actor, stored, description_md).await?;
    let stripped = crate::mdfiles::strip_file_links(&restored);
    let description_md = if stripped.is_empty() {
        String::new()
    } else {
        crate::mdbody::check(
            &stripped,
            crate::mdbody::Rules {
                max_bytes: BODY_MAX_BYTES,
                allow_blank: true,
            },
        )?
        .text
    };
    validate_type(tx, project_id, type_id).await?;
    validate_labels_plain(tx, project_id, &label_ids).await?;
    if let Some(violation) = label_groups::single_violations(tx, project_id, &label_ids)
        .await?
        .into_iter()
        .next()
    {
        return Err(label_groups::single_error(&violation));
    }
    if let Some(assignee) = assignee_id
        && let Some(problem) =
            assignee_problem(tx, workspace, project_id, None, assignee, true).await?
    {
        return Err(CoreError::validation(problem.message()));
    }
    let estimate = match estimate {
        None => None,
        Some(value) => plan_fields::resolve_estimate(
            tx,
            project_id,
            "TASK",
            Some(EstimateInput { value, unit: None }),
        )
        .await?
        .map(|estimate| estimate.value),
    };
    Ok(Checked {
        name,
        summary,
        title,
        description_md,
        type_id,
        priority,
        assignee_id,
        label_ids,
        estimate,
    })
}

async fn live_count(tx: &mut PgConnection, project_id: Uuid) -> Result<i64, CoreError> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM penfii.ticket_templates WHERE project_id=$1 AND deleted_at IS NULL",
    )
    .bind(project_id)
    .fetch_one(&mut *tx)
    .await?)
}

/// The templates of a Project in the order they were made, for anyone who may create Tickets there.
pub async fn list_templates(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
) -> Result<Vec<TicketTemplate>, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let (workspace, role) = require_project_role(&mut tx, project_id, actor, false).await?;
    if !can_collaborate(&role) {
        return Err(CoreError::forbidden("project editor required"));
    }
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.ticket_templates WHERE project_id=$1 AND deleted_at IS NULL ORDER BY created_at, id"
    ))
    .bind(project_id)
    .fetch_all(&mut *tx)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        out.push(present(&mut tx, actor, workspace, row_template(row)?).await?);
    }
    tx.commit().await?;
    Ok(out)
}

/// One template. A template of a Project the person cannot create Tickets in is not found.
pub async fn get_template(
    pool: &PgPool,
    actor: Uuid,
    template_id: Uuid,
) -> Result<TicketTemplate, CoreError> {
    let mut conn = pool.acquire().await?;
    crate::db::make_instance_key(&mut conn).await;
    let mut tx = crate::db::read_snapshot(&mut conn).await?;
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.ticket_templates WHERE id=$1 AND deleted_at IS NULL"
    ))
    .bind(template_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let template = row_template(&row)?;
    let (workspace, role) =
        require_project_role(&mut tx, template.project_id, actor, false).await?;
    if !can_collaborate(&role) {
        // A viewer is not told that the Project has templates.
        return Err(CoreError::NotFound);
    }
    let template = present(&mut tx, actor, workspace, template).await?;
    tx.commit().await?;
    Ok(template)
}

async fn require_manager(
    tx: &mut PgConnection,
    project_id: Uuid,
    actor: Uuid,
) -> Result<Uuid, CoreError> {
    let (workspace, role) = require_project_role(tx, project_id, actor, false).await?;
    if !can_collaborate(&role) {
        return Err(CoreError::NotFound);
    }
    if !can_manage(&role) {
        return Err(CoreError::forbidden("project admin required"));
    }
    Ok(workspace)
}

pub async fn create_template(
    pool: &PgPool,
    actor: Uuid,
    project_id: Uuid,
    input: TemplateInput,
    idempotency_key: &str,
) -> Result<TicketTemplate, CoreError> {
    let mut tx = pool.begin().await?;
    let workspace = require_manager(&mut tx, project_id, actor).await?;
    let body = json!({
        "projectId": project_id, "name": input.name.trim(), "summary": input.summary, "title": input.title,
        "descriptionMd": input.description_md, "typeId": input.type_id, "priority": input.priority,
        "assigneeId": input.assignee_id, "labelIds": input.label_ids, "estimate": input.estimate,
        "isDefault": input.is_default,
    });
    if let Some(done) = crate::platform::replay::<TicketTemplate>(
        &mut tx,
        workspace,
        actor,
        idempotency_key,
        "ticket_template.create",
        &body,
    )
    .await?
    {
        tx.commit().await?;
        return Ok(done);
    }
    // Serialise the writers of one Project's templates, so the count and the default mark are decided one at a time.
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1 FOR UPDATE")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    if live_count(&mut tx, project_id).await? >= MAX_TEMPLATES_PER_PROJECT {
        return Err(CoreError::rule(
            "ticket_template_limit",
            format!("a Project keeps at most {MAX_TEMPLATES_PER_PROJECT} templates"),
        ));
    }
    let checked = check_values(
        &mut tx,
        actor,
        workspace,
        project_id,
        None,
        &input.name,
        &input.summary,
        &input.title,
        &input.description_md,
        input.type_id,
        input.priority,
        input.assignee_id,
        input.label_ids,
        input.estimate,
    )
    .await?;
    let id = Uuid::new_v4();
    if input.is_default {
        clear_default(&mut tx, project_id).await?;
    }
    let inserted = sqlx::query(&format!(
        "INSERT INTO penfii.ticket_templates(id,workspace_id,project_id,name,name_key,summary,title,description_md,type_id,priority,assignee_id,label_ids,estimate_value,is_default,created_by)
         VALUES($1,$2,$3,$4,lower($4),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING {COLUMNS}"
    ))
    .bind(id)
    .bind(workspace)
    .bind(project_id)
    .bind(&checked.name)
    .bind(&checked.summary)
    .bind(&checked.title)
    .bind(&checked.description_md)
    .bind(checked.type_id)
    .bind(&checked.priority)
    .bind(checked.assignee_id)
    .bind(&checked.label_ids)
    .bind(&checked.estimate)
    .bind(input.is_default)
    .bind(actor)
    .fetch_one(&mut *tx)
    .await;
    let row = match inserted {
        Ok(row) => row,
        Err(error) if is_unique(&error) => return Err(name_taken()),
        Err(error) => return Err(error.into()),
    };
    let template = present(&mut tx, actor, workspace, row_template(&row)?).await?;
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "TICKET_TEMPLATE",
        id,
        "ticket_template.created",
        Some(actor),
        json!({"projectId": project_id}),
    )
    .await?;
    crate::platform::finish(&mut tx, workspace, actor, idempotency_key, 201, &template).await?;
    tx.commit().await?;
    Ok(template)
}

async fn clear_default(tx: &mut PgConnection, project_id: Uuid) -> Result<(), CoreError> {
    sqlx::query(
        "UPDATE penfii.ticket_templates SET is_default=false, version=version+1, updated_at=now()
         WHERE project_id=$1 AND is_default AND deleted_at IS NULL",
    )
    .bind(project_id)
    .execute(&mut *tx)
    .await?;
    Ok(())
}

pub async fn update_template(
    pool: &PgPool,
    actor: Uuid,
    template_id: Uuid,
    expected_version: i64,
    change: TemplateUpdate,
) -> Result<TicketTemplate, CoreError> {
    let mut tx = pool.begin().await?;
    let project_id: Uuid = sqlx::query_scalar(
        "SELECT project_id FROM penfii.ticket_templates WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(template_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let workspace = require_manager(&mut tx, project_id, actor).await?;
    sqlx::query("SELECT 1 FROM penfii.projects WHERE id=$1 FOR UPDATE")
        .bind(project_id)
        .execute(&mut *tx)
        .await?;
    let row = sqlx::query(&format!(
        "SELECT {COLUMNS} FROM penfii.ticket_templates WHERE id=$1 AND deleted_at IS NULL FOR UPDATE"
    ))
    .bind(template_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let current = row_template(&row)?;
    if current.version != expected_version {
        return Err(version_conflict(current.version));
    }
    let is_default = change.is_default.unwrap_or(current.is_default);
    let checked = check_values(
        &mut tx,
        actor,
        workspace,
        project_id,
        Some((
            Body::new("ticket_template", template_id, current.version),
            current.description_md.as_str(),
        )),
        change.name.as_deref().unwrap_or(&current.name),
        change.summary.as_deref().unwrap_or(&current.summary),
        change.title.as_deref().unwrap_or(&current.title),
        change
            .description_md
            .as_deref()
            .unwrap_or(&current.description_md),
        change.type_id.unwrap_or(current.type_id),
        change.priority.unwrap_or_else(|| current.priority.clone()),
        change.assignee_id.unwrap_or(current.assignee_id),
        change
            .label_ids
            .unwrap_or_else(|| current.label_ids.clone()),
        change.estimate.unwrap_or_else(|| current.estimate.clone()),
    )
    .await?;
    if is_default && !current.is_default {
        clear_default(&mut tx, project_id).await?;
    }
    let updated = sqlx::query(&format!(
        "UPDATE penfii.ticket_templates SET name=$2, name_key=lower($2), summary=$3, title=$4, description_md=$5, type_id=$6,
             priority=$7, assignee_id=$8, label_ids=$9, estimate_value=$10, is_default=$11, version=version+1, updated_at=now()
         WHERE id=$1 RETURNING {COLUMNS}"
    ))
    .bind(template_id)
    .bind(&checked.name)
    .bind(&checked.summary)
    .bind(&checked.title)
    .bind(&checked.description_md)
    .bind(checked.type_id)
    .bind(&checked.priority)
    .bind(checked.assignee_id)
    .bind(&checked.label_ids)
    .bind(&checked.estimate)
    .bind(is_default)
    .fetch_one(&mut *tx)
    .await;
    let row = match updated {
        Ok(row) => row,
        Err(error) if is_unique(&error) => return Err(name_taken()),
        Err(error) => return Err(error.into()),
    };
    let template = present(&mut tx, actor, workspace, row_template(&row)?).await?;
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "TICKET_TEMPLATE",
        template_id,
        "ticket_template.updated",
        Some(actor),
        json!({"projectId": project_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(template)
}

/// Deletes a template. A Ticket made from it is not touched: nothing links them. A default template that is deleted
/// is no longer the default.
pub async fn delete_template(
    pool: &PgPool,
    actor: Uuid,
    template_id: Uuid,
    expected_version: i64,
) -> Result<(), CoreError> {
    let mut tx = pool.begin().await?;
    let project_id: Uuid = sqlx::query_scalar(
        "SELECT project_id FROM penfii.ticket_templates WHERE id=$1 AND deleted_at IS NULL",
    )
    .bind(template_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    let workspace = require_manager(&mut tx, project_id, actor).await?;
    let version: i64 = sqlx::query_scalar(
        "SELECT version FROM penfii.ticket_templates WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(template_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(CoreError::NotFound)?;
    if version != expected_version {
        return Err(version_conflict(version));
    }
    sqlx::query(
        "UPDATE penfii.ticket_templates SET deleted_at=now(), is_default=false, version=version+1, updated_at=now() WHERE id=$1",
    )
    .bind(template_id)
    .execute(&mut *tx)
    .await?;
    crate::events::emit_simple(
        &mut tx,
        workspace,
        "TICKET_TEMPLATE",
        template_id,
        "ticket_template.deleted",
        Some(actor),
        json!({"projectId": project_id}),
    )
    .await?;
    tx.commit().await?;
    Ok(())
}
