//! The commands about accounts, their sessions and their places in workspaces.

use super::{DRY_RUN_NOTE, explain, fail};
use penfii_core::identity::{self, BootstrapInput};
use penfii_core::membership::{self, JoinOutcome, OperatorJoin};
use sqlx::PgPool;

pub(crate) async fn end_sessions(pool: &PgPool, apply: bool) {
    let (sessions, accounts) = penfii_core::identity::end_all_sessions(pool, apply)
        .await
        .unwrap_or_else(|error| fail(format!("end-sessions: {}", explain(&error))));
    println!("sessions not yet ended (expired ones included): {sessions}, accounts: {accounts}");
    if !apply {
        println!("{DRY_RUN_NOTE}");
    }
}

pub(crate) async fn bootstrap(
    pool: &PgPool,
    email: String,
    display_name: String,
    workspace_name: String,
    time_zone: String,
    password: Option<String>,
) {
    let input = BootstrapInput {
        email,
        password: password.expect("read above"),
        display_name,
        workspace_name,
        time_zone,
    };
    print_account(identity::bootstrap(pool, input).await);
}

pub(crate) async fn create_user(
    pool: &PgPool,
    email: String,
    display_name: String,
    workspace: uuid::Uuid,
    role: String,
    password: Option<String>,
) {
    let password = password.expect("read above");
    let joined = membership::operator_create_member(
        pool,
        workspace,
        &email,
        &password,
        &display_name,
        &role,
    )
    .await
    .unwrap_or_else(|error| fail(format!("create-user: {}", explain(&error))));
    print_join(&joined, &role);
}

pub(crate) async fn workspace_add_member(
    pool: &PgPool,
    email: String,
    workspace: uuid::Uuid,
    role: String,
) {
    let joined = membership::operator_add_member(pool, workspace, &email, &role)
        .await
        .unwrap_or_else(|error| fail(format!("workspace-add-member: {}", explain(&error))));
    if let JoinOutcome::AlreadyMember { role: current } = &joined.outcome {
        fail(format!(
            "workspace-add-member: the account {} is already a member of {} as {current}; nothing was changed (workspace-set-role changes the role)",
            joined.user_id, joined.workspace_id
        ));
    }
    print_join(&joined, &role);
}

pub(crate) async fn workspace_set_role(
    pool: &PgPool,
    email: String,
    workspace: uuid::Uuid,
    role: String,
) {
    let change = penfii_core::admin::operator_set_member_role(pool, workspace, &email, &role)
        .await
        .unwrap_or_else(|error| fail(format!("workspace-set-role: {}", explain(&error))));
    println!(
        "result {}",
        if change.changed {
            "changed"
        } else {
            "unchanged"
        }
    );
    println!("user_id {}", change.user_id);
    println!("workspace_id {workspace}");
    println!("role {}", change.after);
    if change.changed {
        println!("was {}", change.before);
    }
}

pub(crate) async fn workspace_list(pool: &PgPool) {
    let workspaces = penfii_core::admin::operator_list_workspaces(pool)
        .await
        .unwrap_or_else(|error| fail(format!("workspace-list: {}", explain(&error))));
    for w in &workspaces {
        // A disabled account cannot sign in, so it is marked wherever it is counted.
        let owners: Vec<String> = w
            .owners
            .iter()
            .map(|email| {
                if w.disabled_owners.contains(email) {
                    format!("{email}(disabled)")
                } else {
                    email.clone()
                }
            })
            .collect();
        println!(
            "{} members={} disabled={} owners={} time_zone={} created={} name={:?}",
            w.id,
            w.active_members,
            w.disabled_members,
            if owners.is_empty() {
                "-".to_string()
            } else {
                owners.join(",")
            },
            w.time_zone,
            w.created_at.to_rfc3339(),
            w.name
        );
    }
    println!("workspaces: {}", workspaces.len());
}

pub(crate) async fn user_identities(pool: &PgPool, email: String) {
    let found = identity::admin_identities(pool, &email)
        .await
        .unwrap_or_else(|error| fail(format!("identities: {error:?}")));
    println!(
        "user {} password={} mfa={} disabled={}",
        found.user_id, found.has_password, found.mfa_enabled, found.disabled
    );
    for item in found.identities {
        println!(
            "  {} email={} linked={} last_login={}",
            item.provider,
            item.email.as_deref().unwrap_or("-"),
            item.linked_at.to_rfc3339(),
            item.last_login_at
                .map(|t| t.to_rfc3339())
                .unwrap_or_else(|| "-".into())
        );
    }
}

pub(crate) async fn user_set_password(pool: &PgPool, email: String, password: Option<String>) {
    let password = password.expect("read above");
    let user_id = identity::admin_set_password(pool, &email, &password)
        .await
        .unwrap_or_else(|error| fail(format!("set-password: {error:?}")));
    println!("password set for {user_id}; all sessions and connected apps ended");
}

pub(crate) async fn user_mfa_reset(pool: &PgPool, email: String) {
    let user_id = identity::operator_reset_mfa(pool, &email)
        .await
        .unwrap_or_else(|error| fail(format!("user-mfa-reset: {error:?}")));
    println!(
        "two-step verification turned off for {user_id}; all sessions and connected apps ended"
    );
}

pub(crate) async fn user_set_email(pool: &PgPool, email: String, new_email: String) {
    let user_id = identity::operator_set_email(pool, &email, &new_email)
        .await
        .unwrap_or_else(|error| fail(format!("user-set-email: {error:?}")));
    println!(
        "account {user_id} now uses {new_email}; the address is unverified (no password reset is mailed to it until the person confirms it)"
    );
}

pub(crate) async fn user_disable(pool: &PgPool, email: String) {
    let change = penfii_core::accounts::operator_set_account_disabled(pool, &email, true)
        .await
        .unwrap_or_else(|error| fail(format!("user-disable: {error:?}")));
    println!(
        "account {} disabled; all sessions and connected apps ended",
        change.user_id
    );
    print_admin_impact(&change.impacts);
}

pub(crate) async fn user_enable(pool: &PgPool, email: String) {
    let change = penfii_core::accounts::operator_set_account_disabled(pool, &email, false)
        .await
        .unwrap_or_else(|error| fail(format!("user-enable: {error:?}")));
    println!("account {} enabled", change.user_id);
}

fn print_account(created: Result<identity::BootstrapOutput, penfii_core::CoreError>) {
    let output = created.unwrap_or_else(|error| fail(format!("account command failed: {error:?}")));
    println!("user_id {}", output.user_id);
    println!("workspace_id {}", output.workspace_id);
}

/// What disabling an account left without an admin or manager, if anything. Disabling is never refused
/// for it; a workspace owner or admin names a new admin for such a project, or a manager for such a
/// private channel, in the web app (workspace administration), or the account is enabled again.
fn print_admin_impact(impacts: &[penfii_core::accounts::WorkspaceImpact]) {
    for impact in impacts {
        for project in &impact.projects {
            let what = match project.kind.as_str() {
                "NO_ADMIN" => "now has no admin who can act",
                _ => "has lost its last direct admin (an admin through a team or group remains)",
            };
            println!(
                "warning: project {:?} ({}) in workspace {} {what}",
                project.name, project.project_id, impact.workspace_id
            );
        }
        for channel in &impact.channels {
            println!(
                "warning: private channel {:?} ({}) in workspace {} now has no manager who can act",
                channel.name, channel.channel_id, impact.workspace_id
            );
        }
    }
}

/// What a join did: whether the person is new or came back, and who is in which role.
fn print_join(joined: &OperatorJoin, role: &str) {
    let result = match joined.outcome {
        JoinOutcome::Joined => "joined",
        JoinOutcome::Rejoined => "rejoined",
        JoinOutcome::AlreadyMember { .. } => "already_member",
    };
    println!("result {result}");
    println!("user_id {}", joined.user_id);
    println!("workspace_id {}", joined.workspace_id);
    println!("role {role}");
}
