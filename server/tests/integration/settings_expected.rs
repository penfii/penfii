//! PFI-239: a settings write that says what it read (`expected`, `expectedRole`) does not overwrite what
//! somebody else changed since; without it the write behaves as before.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::mcp_oauth::{Env, add_member, error_code, modern_call, rest, setup, token_for};
use crate::mcp_support::user_id;

async fn send(env: &Env, method: &str, path: &str, body: Value) -> crate::common::Reply {
    rest(env, method, path, &env.owner_cookie, None, Some(body)).await
}

async fn ok(env: &Env, method: &str, path: &str, body: Value) -> Value {
    let reply = send(env, method, path, body).await;
    assert!(reply.status.is_success(), "{method} {path}: {}", reply.body);
    reply.body
}

async fn stale(env: &Env, method: &str, path: &str, body: Value) {
    let reply = send(env, method, path, body.clone()).await;
    assert_eq!(reply.status, 409, "{method} {path} {body}: {}", reply.body);
    assert_eq!(reply.body["code"], "version_conflict", "{}", reply.body);
}

async fn text(env: &Env, sql: &'static str, id: Uuid) -> Option<String> {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

async fn audits(env: &Env) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM penfii.audit_entries")
        .fetch_one(&env.pool)
        .await
        .unwrap()
}

fn id_of(value: &Value) -> Uuid {
    value["id"].as_str().unwrap().parse().unwrap()
}

/// The write is held at the row another transaction changed and did not commit yet; after the commit it
/// compares against the new value. A write that does not lock the row answers before it is ever blocked.
async fn overtaken(
    env: &Env,
    change: &'static str,
    id: Uuid,
    method: &str,
    path: &str,
    body: Value,
) {
    let mut other = env.pool.begin().await.unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *other)
        .await
        .unwrap();
    sqlx::query(change)
        .bind(id)
        .execute(&mut *other)
        .await
        .unwrap();
    let request = stale(env, method, path, body);
    tokio::pin!(request);
    let waiting = async {
        loop {
            let blocked: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
            )
            .bind(pid)
            .fetch_one(&env.pool)
            .await
            .unwrap();
            if blocked {
                break;
            }
        }
    };
    tokio::select! {
        () = waiting => {}
        () = &mut request => panic!("{path} answered without waiting for the row"),
    }
    other.commit().await.unwrap();
    request.await;
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn workspace_settings_keep_the_other_change(pool: PgPool) {
    let env = setup(pool).await;
    let ws = env.workspace_id;
    let path = format!("/v1/workspaces/{ws}");
    let name = "SELECT name FROM penfii.workspaces WHERE id = $1";
    ok(&env, "PATCH", &path, json!({"name": "Theirs"})).await;
    let written = audits(&env).await;
    // Read "W", somebody renamed it since.
    stale(
        &env,
        "PATCH",
        &path,
        json!({"name": "Mine", "expected": {"name": "W"}}),
    )
    .await;
    assert_eq!(text(&env, name, ws).await.as_deref(), Some("Theirs"));
    assert_eq!(
        audits(&env).await,
        written,
        "a refused write leaves no record"
    );
    // Only the time zone is changed, and only it is compared: the rename does not matter.
    ok(
        &env,
        "PATCH",
        &path,
        json!({"timeZone": "UTC", "expected": {"timeZone": "Asia/Seoul"}}),
    )
    .await;
    // The request sent again after its answer was lost succeeds.
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Theirs", "expected": {"name": "W"}}),
    )
    .await;
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Mine", "expected": {"name": " Theirs "}}),
    )
    .await;
    // Without `expected` the write overwrites, as before.
    ok(&env, "PATCH", &path, json!({"name": "Last"})).await;
    let unknown = send(
        &env,
        "PATCH",
        &path,
        json!({"name": "x", "expected": {"nmae": "Last"}}),
    )
    .await;
    assert_eq!(unknown.status, 400, "{}", unknown.body);
    overtaken(
        &env,
        "UPDATE penfii.workspaces SET name = 'Overtaken' WHERE id = $1",
        ws,
        "PATCH",
        &path,
        json!({"name": "Mine", "expected": {"name": "Last"}}),
    )
    .await;
    assert_eq!(text(&env, name, ws).await.as_deref(), Some("Overtaken"));
    // A write that changes nothing leaves no record; one that does says which field it was.
    let written = audits(&env).await;
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Overtaken", "timeZone": "UTC"}),
    )
    .await;
    assert_eq!(audits(&env).await, written);
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Overtaken", "timeZone": "Asia/Seoul"}),
    )
    .await;
    assert_eq!(audits(&env).await, written + 1);
    let data: Value = sqlx::query_scalar(
        "SELECT data FROM penfii.audit_entries WHERE action_code = 'workspace.updated' ORDER BY occurred_at DESC LIMIT 1",
    )
    .fetch_one(&env.pool)
    .await
    .unwrap();
    assert_eq!(data["nameChanged"], false, "{data}");
    assert_eq!(data["timeZone"], "Asia/Seoul", "{data}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn team_settings_and_member_roles_keep_the_other_change(pool: PgPool) {
    let env = setup(pool).await;
    add_member(&env, "mina@penfii.test", "MEMBER").await;
    let mina = user_id(&env, "mina@penfii.test").await;
    let ws = env.workspace_id;
    // A description with a reference: what is read is what is stored, so sending it back is no conflict.
    let described = format!("See [the plan](penfii:ticket/{}).", Uuid::new_v4());
    let team = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/teams"),
        json!({"name": "Core", "description": described,
               "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    let team_id = id_of(&team);
    let path = format!("/v1/workspaces/{ws}/teams/{team_id}");
    let read = team["description"].as_str().unwrap().to_string();
    ok(
        &env,
        "PATCH",
        &path,
        json!({"description": "Theirs", "expected": {"description": read}}),
    )
    .await;
    let description = "SELECT description FROM penfii.teams WHERE id = $1";
    stale(&env, "PATCH", &path, json!({"name": "Mine", "description": "Mine", "expected": {"name": "Core", "description": read}})).await;
    assert_eq!(
        text(&env, description, team_id).await.as_deref(),
        Some("Theirs")
    );
    stale(
        &env,
        "PATCH",
        &path,
        json!({"description": "Mine", "expected": {"description": null}}),
    )
    .await;
    // A rename that compares only the name leaves the other person's description.
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Renamed", "expected": {"name": "Core"}}),
    )
    .await;
    assert_eq!(
        text(&env, description, team_id).await.as_deref(),
        Some("Theirs")
    );
    ok(
        &env,
        "PATCH",
        &path,
        json!({"description": "Theirs", "expected": {"description": "old"}}),
    )
    .await;
    overtaken(
        &env,
        "UPDATE penfii.teams SET description = 'Overtaken' WHERE id = $1",
        team_id,
        "PATCH",
        &path,
        json!({"description": "Mine", "expected": {"description": "Theirs"}}),
    )
    .await;

    let member = format!("{path}/members/{mina}");
    let role = "SELECT (SELECT role FROM penfii.team_members WHERE user_id = $1)";
    ok(
        &env,
        "PUT",
        &member,
        json!({"role": "MEMBER", "expectedRole": null}),
    )
    .await;
    ok(
        &env,
        "PUT",
        &member,
        json!({"role": "MEMBER", "expectedRole": null}),
    )
    .await;
    stale(
        &env,
        "PUT",
        &member,
        json!({"role": "MANAGER", "expectedRole": null}),
    )
    .await;
    let removed = rest(&env, "DELETE", &member, &env.owner_cookie, None, None).await;
    assert!(removed.status.is_success(), "{}", removed.body);
    // The old row of a removed person does not put them back.
    stale(
        &env,
        "PUT",
        &member,
        json!({"role": "MANAGER", "expectedRole": "MEMBER"}),
    )
    .await;
    assert_eq!(text(&env, role, mina).await, None);
    ok(&env, "PUT", &member, json!({"role": "MEMBER"})).await;
    overtaken(
        &env,
        "UPDATE penfii.team_members SET role = 'MANAGER' WHERE user_id = $1",
        mina,
        "PUT",
        &member,
        json!({"role": "MEMBER", "expectedRole": "MEMBER"}),
    )
    .await;
    // `MEMBER` is what is asked for and `MANAGER` what somebody set: refused, not put back.
    assert_eq!(text(&env, role, mina).await.as_deref(), Some("MANAGER"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn channel_description_department_and_grant_keep_the_other_change(pool: PgPool) {
    let env = setup(pool).await;
    add_member(&env, "mina@penfii.test", "MEMBER").await;
    let mina = user_id(&env, "mina@penfii.test").await;
    let ws = env.workspace_id;

    let channel = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        json!({"name": "plans", "visibility": "PUBLIC"}),
    )
    .await;
    let channel_id = id_of(&channel);
    let path = format!("/v1/channels/{channel_id}");
    let description = "SELECT description FROM penfii.channels WHERE id = $1";
    ok(
        &env,
        "PATCH",
        &path,
        json!({"description": "Theirs", "expected": {"description": null}}),
    )
    .await;
    stale(
        &env,
        "PATCH",
        &path,
        json!({"description": "Mine", "expected": {"description": null}}),
    )
    .await;
    assert_eq!(
        text(&env, description, channel_id).await.as_deref(),
        Some("Theirs")
    );
    ok(
        &env,
        "PATCH",
        &path,
        json!({"allowMemberInvites": false, "expected": {"description": null}}),
    )
    .await;
    ok(&env, "PATCH", &path, json!({"description": "Mine"})).await;
    overtaken(
        &env,
        "UPDATE penfii.channels SET description = 'Overtaken' WHERE id = $1",
        channel_id,
        "PATCH",
        &path,
        json!({"description": "Again", "expected": {"description": "Mine"}}),
    )
    .await;

    let departments = format!("/v1/workspaces/{ws}/departments");
    let top = id_of(&ok(&env, "POST", &departments, json!({"name": "Top"})).await);
    let child = id_of(&ok(&env, "POST", &departments, json!({"name": "Child"})).await);
    let path = format!("{departments}/{child}");
    let name = "SELECT name FROM penfii.departments WHERE id = $1";
    // Somebody moves it; a rename from the old tree must not move it back.
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Child", "parentId": top, "expected": {"name": "Child", "parentId": null}}),
    )
    .await;
    stale(&env, "PATCH", &path, json!({"name": "Renamed", "parentId": null, "expected": {"name": "Child", "parentId": null}})).await;
    assert_eq!(text(&env, name, child).await.as_deref(), Some("Child"));
    // The rename with the latest parent, comparing the name alone, goes through.
    ok(
        &env,
        "PATCH",
        &path,
        json!({"name": "Renamed", "parentId": top, "expected": {"name": "Child"}}),
    )
    .await;
    overtaken(
        &env,
        "UPDATE penfii.departments SET name = 'Overtaken' WHERE id = $1",
        child,
        "PATCH",
        &path,
        json!({"name": "Mine", "parentId": top, "expected": {"name": "Renamed"}}),
    )
    .await;

    let project = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        json!({"name": "Payments", "teamIds": []}),
    )
    .await;
    let grant = format!("/v1/projects/{}/grants/{mina}", id_of(&project));
    let role = "SELECT (SELECT role FROM penfii.project_user_grants WHERE user_id = $1)";
    ok(
        &env,
        "PUT",
        &grant,
        json!({"role": "EDITOR", "expectedRole": null}),
    )
    .await;
    stale(
        &env,
        "PUT",
        &grant,
        json!({"role": "VIEWER", "expectedRole": null}),
    )
    .await;
    let removed = rest(&env, "DELETE", &grant, &env.owner_cookie, None, None).await;
    assert!(removed.status.is_success(), "{}", removed.body);
    stale(
        &env,
        "PUT",
        &grant,
        json!({"role": "VIEWER", "expectedRole": "EDITOR"}),
    )
    .await;
    assert_eq!(text(&env, role, mina).await, None);
    ok(&env, "PUT", &grant, json!({"role": "EDITOR"})).await;
    overtaken(
        &env,
        "UPDATE penfii.project_user_grants SET role = 'VIEWER' WHERE user_id = $1",
        mina,
        "PUT",
        &grant,
        json!({"role": "ADMIN", "expectedRole": "EDITOR"}),
    )
    .await;
    assert_eq!(text(&env, role, mina).await.as_deref(), Some("VIEWER"));
    // The same role again changes nothing and leaves no record.
    let written = audits(&env).await;
    ok(&env, "PUT", &grant, json!({"role": "VIEWER"})).await;
    assert_eq!(audits(&env).await, written);
    // A grant stored with the old name of ADMIN is listed as ADMIN, and can be changed by who read that.
    sqlx::query("UPDATE penfii.project_user_grants SET role = 'OWNER' WHERE user_id = $1")
        .bind(mina)
        .execute(&env.pool)
        .await
        .unwrap();
    ok(
        &env,
        "PUT",
        &grant,
        json!({"role": "EDITOR", "expectedRole": "ADMIN"}),
    )
    .await;
    assert_eq!(text(&env, role, mina).await.as_deref(), Some("EDITOR"));

    // PFI-308: a Team's participation, set from two screens that read the same thing.
    let team = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/teams"),
        json!({"name": "Core", "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    let link = format!("/v1/projects/{}/teams/{}", id_of(&project), id_of(&team));
    ok(&env, "PUT", &link, Value::Null).await;
    let participation = format!("{link}/participation");
    let of_team = "SELECT (SELECT access_role FROM penfii.project_teams WHERE team_id = $1)";
    ok(
        &env,
        "PUT",
        &participation,
        json!({"role": "EDITOR", "expectedRole": null}),
    )
    .await;
    stale(
        &env,
        "PUT",
        &participation,
        json!({"role": "ADMIN", "expectedRole": null}),
    )
    .await;
    assert_eq!(
        text(&env, of_team, id_of(&team)).await.as_deref(),
        Some("EDITOR")
    );
    // Sent again after its answer was lost, or asked for what is already so: accepted, and nothing is recorded.
    let written = audits(&env).await;
    for body in [
        json!({"role": "EDITOR", "expectedRole": null}),
        json!({"role": "EDITOR"}),
    ] {
        ok(&env, "PUT", &participation, body).await;
    }
    assert_eq!(audits(&env).await, written);
    overtaken(
        &env,
        "UPDATE penfii.project_teams SET access_role = 'VIEWER' WHERE team_id = $1",
        id_of(&team),
        "PUT",
        &participation,
        json!({"role": "ADMIN", "expectedRole": "EDITOR"}),
    )
    .await;
    assert_eq!(
        text(&env, of_team, id_of(&team)).await.as_deref(),
        Some("VIEWER")
    );
    // A caller that says nothing about what it read changes the role as before.
    ok(&env, "PUT", &participation, json!({"role": "ADMIN"})).await;
    assert_eq!(
        text(&env, of_team, id_of(&team)).await.as_deref(),
        Some("ADMIN")
    );

    // A body without `role` is not `null`: it ends no participation and changes no grant.
    for path in [&participation, &grant] {
        for body in [json!({}), json!({"expectedRole": "ADMIN"})] {
            let reply = send(&env, "PUT", path, body).await;
            assert_eq!(reply.status, 400, "{path}: {}", reply.body);
        }
    }
    assert_eq!(
        text(&env, of_team, id_of(&team)).await.as_deref(),
        Some("ADMIN")
    );

    // The link removed since the role was read is a change somebody else made; a caller that read none, or says
    // nothing, is told to link first.
    ok(&env, "DELETE", &link, Value::Null).await;
    stale(
        &env,
        "PUT",
        &participation,
        json!({"role": "VIEWER", "expectedRole": "ADMIN"}),
    )
    .await;
    for body in [
        json!({"role": "VIEWER", "expectedRole": null}),
        json!({"role": "VIEWER"}),
    ] {
        let reply = send(&env, "PUT", &participation, body).await;
        assert_eq!(reply.status, 400, "{}", reply.body);
    }
}

/// The tools hand the values to the same rule.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn mcp_settings_tools_refuse_what_was_changed_since_it_was_read(pool: PgPool) {
    let env = setup(pool).await;
    add_member(&env, "mina@penfii.test", "MEMBER").await;
    let mina = user_id(&env, "mina@penfii.test").await;
    let ws = env.workspace_id;
    let token = token_for(
        &env,
        &env.owner_cookie,
        "workspace:read workspace:write team:write conversation:write project:manage",
    )
    .await;
    let team = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/teams"),
        json!({"name": "Core", "members": [{"userId": env.owner_id, "role": "MANAGER"}]}),
    )
    .await;
    let channel = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/channels"),
        json!({"name": "plans", "visibility": "PUBLIC"}),
    )
    .await;
    let department = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/departments"),
        json!({"name": "Top"}),
    )
    .await;
    let project = ok(
        &env,
        "POST",
        &format!("/v1/workspaces/{ws}/projects"),
        json!({"name": "Payments", "teamIds": []}),
    )
    .await;
    ok(
        &env,
        "PUT",
        &format!("/v1/projects/{}/teams/{}", id_of(&project), id_of(&team)),
        Value::Null,
    )
    .await;
    crate::mcp_support::set_policy(&env, true, true, true).await;
    for (tool, args) in [
        (
            "workspace_update",
            json!({"workspaceId": ws, "name": "Mine", "expected": {"name": "Old"}}),
        ),
        (
            "team_update",
            json!({"workspaceId": ws, "teamId": team["id"], "name": "Mine", "expected": {"name": "Old"}}),
        ),
        (
            "channel_update",
            json!({"channelId": channel["id"], "description": {"format": "plain", "value": "Mine"}, "expected": {"description": "Old"}}),
        ),
        (
            "department_update",
            json!({"workspaceId": ws, "departmentId": department["id"], "name": "Mine", "expected": {"name": "Old"}}),
        ),
        (
            "project_grant_set",
            json!({"projectId": project["id"], "userId": mina, "role": "EDITOR", "expectedRole": "VIEWER"}),
        ),
        (
            "team_member_set",
            json!({"workspaceId": ws, "teamId": team["id"], "userId": mina, "role": "MEMBER", "expectedRole": "MANAGER"}),
        ),
        (
            "project_team_participation_set",
            json!({"projectId": project["id"], "teamId": team["id"], "role": "EDITOR", "expectedRole": "VIEWER"}),
        ),
    ] {
        let reply = modern_call(&env.app, &token, tool, args).await;
        assert_eq!(
            error_code(&reply),
            "version_conflict",
            "{tool}: {}",
            reply.body
        );
    }
    // `null` is a value ("I read that there was none"), not a missing argument.
    for (tool, args) in [
        (
            "project_grant_set",
            json!({"projectId": project["id"], "userId": mina, "role": "EDITOR", "expectedRole": null}),
        ),
        (
            "team_member_set",
            json!({"workspaceId": ws, "teamId": team["id"], "userId": mina, "role": "MEMBER", "expectedRole": null}),
        ),
    ] {
        let reply = modern_call(&env.app, &token, tool, args).await;
        assert_eq!(
            reply.body["result"]["isError"], false,
            "{tool}: {}",
            reply.body
        );
    }
}
