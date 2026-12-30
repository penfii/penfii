//! Ready-made rule drafts (PFI-072). A template is only a way to fill in a draft: `instantiate` builds the same
//! definition JSON a person would write and hands it to `create_rule`, so validation, approval, scope and every
//! limit are the rule engine's. A rule made from a template is a draft; nobody approves anything until a person
//! validates and activates it.

use penfii_contracts::{
    AutomationRuleDetail, AutomationTemplate, AutomationTemplateInput, CreateAutomationRuleRequest,
};
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::rules;
use crate::error::CoreError;

struct Spec {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    trigger: &'static str,
    inputs: &'static [(&'static str, &'static str, bool)],
}

/// The Korean name and description, the words the web app's template list shows.
fn korean_words(id: &str) -> (&'static str, &'static str) {
    match id {
        "assign_on_status" => (
            "상태에 도달하면 담당자 지정",
            "티켓이 선택한 상태가 되면 선택한 사람(검토자나 알림 대상)을 담당자로 지정합니다. 별도의 검토자 필드는 없습니다.",
        ),
        "triage_new_ticket" => (
            "새 티켓 분류",
            "우선순위가 없는 새 티켓에 보통 우선순위와 선택한 담당자를 지정합니다.",
        ),
        "comment_when_done" => (
            "완료되면 댓글",
            "티켓이 완료 상태가 되면 누가 완료했는지 댓글을 남깁니다. 미완료 하위 작업·의존성 제한은 그대로 적용됩니다.",
        ),
        "due_tomorrow" => (
            "마감 하루 전 알림",
            "매일 아침 내일 마감인 티켓에 댓글을 남깁니다.",
        ),
        "overdue_notice" => (
            "기한 초과 알림",
            "마감일이 지난 뒤 일주일 동안 매일 댓글을 남깁니다.",
        ),
        "parent_start" => (
            "첫 하위 작업이 시작되면 상위 시작",
            "하위 작업이 진행 중 상태가 되고 상위 작업이 시작 전이면 상위 작업을 선택한 상태로 옮깁니다.",
        ),
        "parent_complete" => (
            "모든 하위 작업이 끝나면 상위 완료",
            "마지막 미완료 하위 작업이 완료되면 상위 작업을 선택한 상태로 옮깁니다. 상위 작업의 워크플로 제한은 그대로 적용되며, 거부되면 이 단계는 차단됩니다.",
        ),
        "weekly_status" => (
            "채널 주간 현황",
            "매주 금요일 17:00에 최근 7일간 완료된 티켓 수와 최대 20건의 목록을 선택한 채널에 올립니다. 프로젝트 밖 채널은 관리자의 공개 승인이 필요합니다.",
        ),
        "escalate_button" => (
            "에스컬레이션 버튼",
            "티켓에 버튼을 추가해 누르면 긴급으로 바꾸고 입력한 메모를 댓글로 남깁니다.",
        ),
        "recurring_task" => (
            "반복 작업",
            "매주 월요일 09:00에 이 프로젝트에 정한 제목의 티켓을 만들고, 사람을 고르면 그 사람에게 배정합니다.",
        ),
        "sprint_notice" => (
            "스프린트 시작 알림",
            "이 프로젝트의 스프린트가 시작되면 선택한 채널에 알림을 올립니다. 프로젝트 밖 채널은 관리자의 공개 승인이 필요합니다.",
        ),
        "cross_project_move" => (
            "특정 상태에서 다른 프로젝트로 이동",
            "티켓이 선택한 상태가 되면 선택한 프로젝트로 옮깁니다. 상태는 이름(없으면 분류)으로 맞추며, 자동으로 맞출 수 없는 값이 있으면 아무것도 옮기지 않고 \"매핑 필요\"로 멈춥니다.",
        ),
        "qa_mirror" => (
            "특정 상태에서 QA 보드에 표시",
            "티켓이 선택한 상태가 되면 선택한 프로젝트 보드의 첫 열에 미러를 놓습니다. 티켓은 그대로 있고, 미러는 그 보드의 집계에 들어가지 않습니다.",
        ),
        _ => unreachable!("every template has Korean words"),
    }
}

const SPECS: &[Spec] = &[
    Spec {
        id: "assign_on_status",
        name: "Assign when a ticket reaches a status",
        description: "When a ticket moves to the chosen status, assign it to the chosen person (for example the reviewer or the person to notify). It sets the assignee; there is no separate reviewer field.",
        trigger: "EVENT",
        inputs: &[("statusId", "STATUS", true), ("assigneeId", "USER", true)],
    },
    Spec {
        id: "triage_new_ticket",
        name: "Triage new tickets",
        description: "A new ticket without a priority gets Medium priority and the chosen assignee.",
        trigger: "EVENT",
        inputs: &[("assigneeId", "USER", true)],
    },
    Spec {
        id: "comment_when_done",
        name: "Comment when a ticket is completed",
        description: "When a ticket reaches a Completed status, add a comment saying who completed it. It never bypasses the open-subtask or dependency limits of completing.",
        trigger: "EVENT",
        inputs: &[],
    },
    Spec {
        id: "due_tomorrow",
        name: "Remind the day before the due date",
        description: "Every morning, comment on tickets that are due tomorrow.",
        trigger: "DUE_DATE",
        inputs: &[("timeZone", "TEXT", false)],
    },
    Spec {
        id: "overdue_notice",
        name: "Comment on overdue tickets",
        description: "Each day for a week after the due date, comment on tickets that are overdue.",
        trigger: "DUE_DATE",
        inputs: &[("timeZone", "TEXT", false)],
    },
    Spec {
        id: "parent_start",
        name: "Start the parent with its first subtask",
        description: "When a subtask moves to an In progress status and its parent has not started, move the parent to the chosen status.",
        trigger: "EVENT",
        inputs: &[("statusId", "STATUS", true)],
    },
    Spec {
        id: "parent_complete",
        name: "Complete the parent when every subtask is done",
        description: "When the last open subtask is completed, move the parent to the chosen status. The parent's own workflow limits still apply; a refused move ends the step as blocked.",
        trigger: "EVENT",
        inputs: &[("statusId", "STATUS", true)],
    },
    Spec {
        id: "weekly_status",
        name: "Weekly status in a channel",
        description: "Every Friday at 17:00, post how many tickets were completed in the last 7 days, with up to 20 of them, to the chosen channel.",
        trigger: "SCHEDULE",
        inputs: &[("channelId", "CHANNEL", true), ("timeZone", "TEXT", false)],
    },
    Spec {
        id: "escalate_button",
        name: "Escalate button",
        description: "A button on tickets that sets the priority to Urgent and records a note you type when you press it.",
        trigger: "MANUAL",
        inputs: &[],
    },
    Spec {
        id: "recurring_task",
        name: "Recurring task",
        description: "Every Monday at 09:00, create a task with the chosen title in this project, assigned to the chosen person if you pick one.",
        trigger: "SCHEDULE",
        inputs: &[
            ("title", "TEXT", true),
            ("assigneeId", "USER", false),
            ("timeZone", "TEXT", false),
        ],
    },
    Spec {
        id: "sprint_notice",
        name: "Sprint start notice",
        description: "When a sprint of this project starts, post a notice to the chosen channel. A channel outside the project needs an administrator disclosure approval.",
        trigger: "EVENT",
        inputs: &[("channelId", "CHANNEL", true)],
    },
    Spec {
        id: "cross_project_move",
        name: "Move to another project at a status",
        description: "When a ticket reaches the chosen status, move it to the chosen project. States map by name (else by category); anything that cannot be mapped stops the step as Mapping needed and moves nothing. It covers two projects, so a workspace administrator creates and approves it.",
        trigger: "EVENT",
        inputs: &[("statusId", "STATUS", true), ("projectId", "PROJECT", true)],
    },
    Spec {
        id: "qa_mirror",
        name: "Show on the QA board at a status",
        description: "When a ticket reaches the chosen status, place a Mirror of it on the chosen project's board, in that board's first column. The ticket stays here; the Mirror counts nothing there. It covers two projects, so a workspace administrator creates and approves it.",
        trigger: "EVENT",
        inputs: &[("statusId", "STATUS", true), ("projectId", "PROJECT", true)],
    },
];

pub fn catalog() -> Vec<AutomationTemplate> {
    SPECS
        .iter()
        .map(|s| AutomationTemplate {
            id: s.id.into(),
            name: s.name.into(),
            description: s.description.into(),
            trigger_kind: s.trigger.into(),
            inputs: s
                .inputs
                .iter()
                .map(|(name, kind, required)| AutomationTemplateInput {
                    name: (*name).into(),
                    kind: (*kind).into(),
                    required: *required,
                })
                .collect(),
        })
        .collect()
}

fn id_input(inputs: &Map<String, Value>, name: &str) -> Result<Uuid, CoreError> {
    inputs
        .get(name)
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or_else(|| CoreError::validation(format!("{name} must be an id")))
}

fn time_zone(inputs: &Map<String, Value>) -> String {
    inputs
        .get("timeZone")
        .and_then(Value::as_str)
        .filter(|z| !z.trim().is_empty())
        .unwrap_or("UTC")
        .to_string()
}

/// The other project of a cross-project template: never the rule's own.
fn target_project(inputs: &Map<String, Value>, project: Uuid) -> Result<Uuid, CoreError> {
    let target = id_input(inputs, "projectId")?;
    if target == project {
        return Err(CoreError::validation(
            "projectId must be another project than the rule's",
        ));
    }
    Ok(target)
}

fn definition(
    id: &str,
    project: Uuid,
    inputs: &Map<String, Value>,
    korean: bool,
) -> Result<Value, CoreError> {
    // The words a rule writes. The `{{…}}` places and variable names are the same in both languages.
    let say = |en: &'static str, ko: &'static str| if korean { ko } else { en };
    let scope = json!({"projectIds": [project], "channelIds": []});
    Ok(match id {
        "assign_on_status" => {
            let status = id_input(inputs, "statusId")?;
            let who = id_input(inputs, "assigneeId")?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                    "filter": {"field": "status", "operator": "changedTo", "value": status}},
                "branches": [{"actions": [{"kind": "assign", "params": {"assigneeId": who}}]}],
                "scope": scope})
        }
        "triage_new_ticket" => {
            let who = id_input(inputs, "assigneeId")?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.created"},
                "branches": [{"when": {"field": "priority", "operator": "isEmpty"},
                    "actions": [
                        {"kind": "update_fields", "params": {"priority": "MEDIUM"}},
                        {"kind": "assign", "params": {"assigneeId": who}}]}],
                "scope": scope})
        }
        "comment_when_done" => json!({"schema": 1,
            "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                "filter": {"field": "statusCategory", "operator": "changedTo", "value": "DONE"}},
            "branches": [{"actions": [{"kind": "comment", "params": {"format": "plain", "text": say("{{ticket.key}} was completed by {{actor.name}}.", "{{actor.name}} 님이 {{ticket.key}}을(를) 완료했습니다.")}}]}],
            "scope": scope}),
        "due_tomorrow" => json!({"schema": 1,
            "trigger": {"kind": "DUE_DATE", "when": {"kind": "BEFORE", "days": 1}, "time": "09:00"},
            "branches": [{"actions": [{"kind": "comment", "params": {"format": "plain", "text": say("{{ticket.key}} is due tomorrow ({{ticket.dueOn}}).", "{{ticket.key}}의 마감일은 내일({{ticket.dueOn}})입니다.")}}]}],
            "scope": scope, "settings": {"timeZone": time_zone(inputs)}}),
        "overdue_notice" => json!({"schema": 1,
            "trigger": {"kind": "DUE_DATE", "when": {"kind": "OVERDUE", "days": 7}, "time": "09:00"},
            "branches": [{"actions": [{"kind": "comment", "params": {"format": "plain", "text": say("{{ticket.key}} is overdue (due {{ticket.dueOn}}).", "{{ticket.key}}의 기한이 지났습니다(마감일 {{ticket.dueOn}}).")}}]}],
            "scope": scope, "settings": {"timeZone": time_zone(inputs)}}),
        "parent_start" => {
            let status = id_input(inputs, "statusId")?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                    "filter": {"field": "statusCategory", "operator": "changedTo", "value": "IN_PROGRESS"}},
                "branches": [{"when": {"context": "PARENT", "field": "statusCategory", "operator": "is", "value": "NOT_STARTED"},
                    "actions": [{"kind": "change_status", "target": "parent", "params": {"statusId": status}}]}],
                "scope": scope})
        }
        "parent_complete" => {
            let status = id_input(inputs, "statusId")?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                    "filter": {"field": "statusCategory", "operator": "changedTo", "value": "DONE"}},
                "branches": [{"when": {"op": "all", "children": [
                        {"context": "PARENT", "field": "openSubtasks", "operator": "eq", "value": 0},
                        {"context": "PARENT", "field": "statusCategory", "operator": "notIn", "value": ["DONE", "CANCELED"]}]},
                    "actions": [{"kind": "change_status", "target": "parent", "params": {"statusId": status}}]}],
                "scope": scope})
        }
        "weekly_status" => {
            let channel = id_input(inputs, "channelId")?;
            json!({"schema": 1,
                "trigger": {"kind": "SCHEDULE", "every": {"kind": "WEEKLY", "days": [5]}, "time": "17:00"},
                "search": {"limit": 20, "filter": {"op": "all", "children": [
                    {"field": "statusCategory", "operator": "is", "value": "DONE"},
                    {"field": "updatedAt", "operator": "lastDays", "value": 7}]}},
                "branches": [{"actions": [{"kind": "send_channel_message", "params": {
                    "format": "plain",
                    "channelId": channel,
                    "text": say("Weekly status: {{search.count}} tickets completed in the last 7 days.\n{{search.list}}\nNot listed here: {{search.more}}", "주간 현황: 최근 7일 동안 티켓 {{search.count}}건을 완료했습니다.\n{{search.list}}\n여기에 없는 티켓: {{search.more}}건")}}]}],
                "scope": {"projectIds": [project], "channelIds": [channel]},
                "settings": {"timeZone": time_zone(inputs)}})
        }
        "escalate_button" => json!({"schema": 1,
            "trigger": {"kind": "MANUAL", "buttonLabel": say("Escalate", "에스컬레이션"), "targetKind": "TICKET", "runnableBy": "EDITOR",
                "variables": [{"name": "note", "valueType": "TEXT", "required": true, "label": say("Note", "메모")}]},
            "branches": [{"actions": [
                {"kind": "update_fields", "params": {"priority": "URGENT"}},
                {"kind": "comment", "params": {"format": "plain", "text": say("Escalated by {{actor.name}}: {{input.note}}", "{{actor.name}} 님이 에스컬레이션했습니다: {{input.note}}")}}]}],
            "scope": scope}),
        "recurring_task" => {
            let title = inputs
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .ok_or_else(|| CoreError::validation("title is required"))?;
            let mut params = json!({"projectId": project, "title": title});
            if inputs
                .get("assigneeId")
                .is_some_and(|v| !v.is_null() && v != "")
            {
                params["assigneeId"] = json!(id_input(inputs, "assigneeId")?);
            }
            json!({"schema": 1,
                "trigger": {"kind": "SCHEDULE", "every": {"kind": "WEEKLY", "days": [1]}, "time": "09:00"},
                "branches": [{"actions": [{"kind": "create_ticket", "params": params}]}],
                "scope": scope, "settings": {"timeZone": time_zone(inputs)}})
        }
        "sprint_notice" => {
            let channel = id_input(inputs, "channelId")?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "sprint.started"},
                "branches": [{"actions": [{"kind": "send_channel_message", "params": {
                    "format": "plain",
                    "channelId": channel,
                    "text": say("A new sprint has started. Check the sprint board for what is planned.", "새 스프린트가 시작되었습니다. 스프린트 보드에서 계획한 작업을 확인하세요.")}}]}],
                "scope": {"projectIds": [project], "channelIds": [channel]}})
        }
        "cross_project_move" => {
            let status = id_input(inputs, "statusId")?;
            let target = target_project(inputs, project)?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                    "filter": {"field": "status", "operator": "changedTo", "value": status}},
                "branches": [{"actions": [{"kind": "move_ticket", "params": {"projectId": target}}]}],
                "scope": {"projectIds": [project, target], "channelIds": []}})
        }
        "qa_mirror" => {
            let status = id_input(inputs, "statusId")?;
            let target = target_project(inputs, project)?;
            let column = id_input(inputs, "columnId")?;
            json!({"schema": 1,
                "trigger": {"kind": "EVENT", "eventKind": "ticket.status_changed",
                    "filter": {"field": "status", "operator": "changedTo", "value": status}},
                "branches": [{"actions": [{"kind": "mirror_ticket", "params": {"projectId": target, "statusId": column}}]}],
                "scope": {"projectIds": [project, target], "channelIds": []}})
        }
        _ => return Err(CoreError::NotFound),
    })
}

/// Makes a draft rule in `project` from a template. The caller needs the same authority as for any new rule.
pub async fn create_from_template(
    pool: &PgPool,
    actor: Uuid,
    template_id: &str,
    workspace_id: Uuid,
    project_id: Uuid,
    name: Option<String>,
    inputs: &Map<String, Value>,
) -> Result<AutomationRuleDetail, CoreError> {
    create_from_template_with(
        pool,
        actor,
        template_id,
        workspace_id,
        project_id,
        name,
        None,
        None,
        inputs,
        None,
    )
    .await
}

/// As [`create_from_template`], with the owner (default: the caller) and a description of the person's own (default:
/// the template's).
#[allow(clippy::too_many_arguments)]
pub async fn create_from_template_with(
    pool: &PgPool,
    actor: Uuid,
    template_id: &str,
    workspace_id: Uuid,
    project_id: Uuid,
    name: Option<String>,
    description: Option<String>,
    owner_user_id: Option<Uuid>,
    inputs: &Map<String, Value>,
    locale: Option<&str>,
) -> Result<AutomationRuleDetail, CoreError> {
    create_from_template_keyed(
        pool,
        actor,
        template_id,
        workspace_id,
        project_id,
        name,
        description,
        owner_user_id,
        inputs,
        locale,
        None,
    )
    .await
}

/// As [`create_from_template_with`], with an idempotency key: a retry returns the rule the first call made.
#[allow(clippy::too_many_arguments)]
pub async fn create_from_template_keyed(
    pool: &PgPool,
    actor: Uuid,
    template_id: &str,
    workspace_id: Uuid,
    project_id: Uuid,
    name: Option<String>,
    description: Option<String>,
    owner_user_id: Option<Uuid>,
    inputs: &Map<String, Value>,
    locale: Option<&str>,
    idempotency_key: Option<&str>,
) -> Result<AutomationRuleDetail, CoreError> {
    let spec = SPECS
        .iter()
        .find(|s| s.id == template_id)
        .ok_or(CoreError::NotFound)?;
    // No value means English, not the account's language: what a script made before stays what it makes (PFI-358).
    if let Some(locale) = locale {
        crate::identity::require_locale(locale)?;
    }
    let korean = locale == Some("ko-KR");
    let (default_name, default_description) = if korean {
        korean_words(spec.id)
    } else {
        (spec.name, spec.description)
    };
    for (input, _, required) in spec.inputs {
        if *required && inputs.get(*input).is_none_or(Value::is_null) {
            return Err(CoreError::validation(format!("{input} is required")));
        }
    }
    let mut inputs = inputs.clone();
    // The QA Mirror goes to the first column of the chosen board: looked up here, inside the Workspace, so the
    // template asks for no column of a board the person may not be looking at.
    if spec.id == "cross_project_move" {
        let target = target_project(&inputs, project_id)?;
        let here: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM penfii.projects WHERE id=$1 AND workspace_id=$2)",
        )
        .bind(target)
        .bind(workspace_id)
        .fetch_one(pool)
        .await?;
        if !here {
            return Err(CoreError::validation(
                "projectId is not a project of this workspace",
            ));
        }
    }
    if spec.id == "qa_mirror" {
        let target = target_project(&inputs, project_id)?;
        let column: Uuid = sqlx::query_scalar(
            "SELECT s.id FROM penfii.workflow_statuses s JOIN penfii.projects p ON p.id=s.project_id
             WHERE s.project_id=$1 AND p.workspace_id=$2 AND s.is_initial AND s.retired_at IS NULL",
        )
        .bind(target)
        .bind(workspace_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| CoreError::validation("projectId is not a project of this workspace"))?;
        inputs.insert("columnId".into(), json!(column));
    }
    let definition = definition(spec.id, project_id, &inputs, korean)?;
    // A rule that acts on a second project is a multi-project (workspace) rule: a project rule's scope is its own
    // project only, and only a workspace administrator approves more than one.
    let cross_project = matches!(spec.id, "cross_project_move" | "qa_mirror");
    rules::create_rule_keyed(
        pool,
        actor,
        CreateAutomationRuleRequest {
            workspace_id,
            scope_kind: if cross_project {
                "WORKSPACE"
            } else {
                "PROJECT"
            }
            .into(),
            project_id: (!cross_project).then_some(project_id),
            name: name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| default_name.to_string()),
            description: Some(
                description
                    .filter(|d| !d.trim().is_empty())
                    .unwrap_or_else(|| default_description.to_string()),
            ),
            owner_user_id,
            definition: Some(definition),
        },
        idempotency_key,
    )
    .await
}
