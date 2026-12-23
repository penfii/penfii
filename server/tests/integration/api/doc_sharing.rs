//! A change that gives anyone more access to a page is made only by somebody who read the current sharing: a list
//! read before a person was taken off it must not put them back (PFI-256).

use super::docs::{api, events_of, make_doc};
use super::inbox::member;
use super::{World, new_project, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// The owner's Workspace with a plain member `x`, another `y`, and a page shared as `extra` says.
struct Scene {
    world: World,
    ws: Uuid,
    x: Uuid,
    x_cookie: String,
    y: Uuid,
    y_cookie: String,
}

impl Scene {
    async fn new(pool: PgPool) -> Scene {
        let world = World::new(pool).await;
        let ws = workspace(&world, &format!("doc-sharing-{}", Uuid::new_v4())).await;
        let (x, x_cookie) = member(&world, ws, "x").await;
        let (y, y_cookie) = member(&world, ws, "y").await;
        Scene {
            world,
            ws,
            x,
            x_cookie,
            y,
            y_cookie,
        }
    }

    fn row(&self, user: Uuid, role: &str) -> Value {
        json!({"userId": user, "role": role})
    }

    fn manager(&self) -> Value {
        self.row(self.world.owner_id, "MANAGER")
    }

    async fn page(&self, visibility: &str, participants: Vec<Value>) -> String {
        let page = make_doc(
            &self.world,
            &self.world.owner_cookie,
            self.ws,
            "Page",
            json!({"visibility": visibility, "participants": participants}),
        )
        .await;
        page["id"].as_str().unwrap().to_owned()
    }

    async fn put(&self, cookie: &str, page: &str, what: &str, body: Value) -> (StatusCode, Value) {
        api(
            &self.world,
            "PUT",
            cookie,
            &format!("/v1/docs/{page}/{what}"),
            Some(body),
        )
        .await
    }

    async fn owner(&self, page: &str, what: &str, body: Value) -> (StatusCode, Value) {
        self.put(&self.world.owner_cookie, page, what, body).await
    }

    async fn reads(&self, cookie: &str, page: &str) -> StatusCode {
        api(
            &self.world,
            "GET",
            cookie,
            &format!("/v1/docs/{page}"),
            None,
        )
        .await
        .0
    }

    /// The share and participants as stored, and the number of sharing events.
    async fn state(&self, page: &str) -> (String, Vec<(Uuid, String)>, usize) {
        let id: Uuid = page.parse().unwrap();
        let share: String = sqlx::query_scalar(
            "SELECT concat_ws(' ', visibility, scope_project_id, scope_team_id) FROM penfii.doc_pages WHERE id=$1",
        )
        .bind(id)
        .fetch_one(&self.world.pool)
        .await
        .unwrap();
        let rows: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT user_id, access_role FROM penfii.doc_page_participants WHERE page_id=$1 ORDER BY user_id",
        )
        .bind(id)
        .fetch_all(&self.world.pool)
        .await
        .unwrap();
        let events = events_of(&self.world.pool, id)
            .await
            .iter()
            .filter(|e| {
                matches!(
                    e.kind.as_str(),
                    "doc.visibility_changed" | "doc.participants_changed"
                )
            })
            .count();
        (share, rows, events)
    }
}

fn conflict((status, body): (StatusCode, Value), names: &str) {
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(body["code"], "version_conflict", "{body}");
    assert!(
        body["message"].as_str().unwrap().contains(names),
        "the message names {names}: {body}"
    );
}

fn share(visibility: &str) -> Value {
    json!({"visibility": visibility, "scopeProjectId": null, "scopeTeamId": null})
}

/// The three ways a screen read before a revocation used to undo it, without and with what it had read.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_stale_sharing_screen_does_not_give_access_back(pool: PgPool) {
    let s = Scene::new(pool).await;

    // 1: a viewer taken off, then an older list saved with somebody else's role changed.
    let old = vec![s.manager(), s.row(s.x, "VIEWER"), s.row(s.y, "VIEWER")];
    let page = s.page("RESTRICTED", old.clone()).await;
    let (status, value) = s
        .owner(
            &page,
            "participants",
            json!({"participants": [s.manager(), s.row(s.y, "VIEWER")]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "removal needs no read: {value}");
    assert_eq!(s.reads(&s.x_cookie, &page).await, StatusCode::NOT_FOUND);
    let before = s.state(&page).await;
    let stale = vec![s.manager(), s.row(s.x, "VIEWER"), s.row(s.y, "EDITOR")];
    conflict(
        s.owner(
            &page,
            "participants",
            json!({"participants": stale.clone()}),
        )
        .await,
        "expectedParticipants",
    );
    conflict(
        s.owner(
            &page,
            "participants",
            json!({"participants": stale.clone(), "expectedParticipants": old.clone()}),
        )
        .await,
        "changed since you read it",
    );
    conflict(
        s.owner(
            &page,
            "access",
            json!({"visibility": "RESTRICTED", "participants": stale, "expected":
                {"visibility": "RESTRICTED", "participants": old}}),
        )
        .await,
        "changed since you read it",
    );
    assert_eq!(s.state(&page).await, before, "nothing changed, no event");
    assert_eq!(s.reads(&s.x_cookie, &page).await, StatusCode::NOT_FOUND);

    // 2: a manager taken off is not made a manager again.
    let old = vec![s.manager(), s.row(s.x, "MANAGER")];
    let page = s.page("RESTRICTED", old.clone()).await;
    let (status, value) = s
        .owner(
            &page,
            "participants",
            json!({"participants": [s.manager()]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let before = s.state(&page).await;
    conflict(
        s.owner(&page, "participants", json!({"participants": old.clone()}))
            .await,
        "expectedParticipants",
    );
    conflict(
        s.owner(
            &page,
            "participants",
            json!({"participants": old.clone(), "expectedParticipants": old}),
        )
        .await,
        "changed since you read it",
    );
    assert_eq!(s.state(&page).await, before);

    // 3: a page closed to the invited is not opened to the Workspace again by a request that saw it open.
    let page = s.page("WORKSPACE", vec![s.manager()]).await;
    let (status, value) = s
        .owner(&page, "visibility", json!({"visibility": "RESTRICTED"}))
        .await;
    assert_eq!(status, StatusCode::OK, "narrowing needs no read: {value}");
    assert_eq!(s.reads(&s.x_cookie, &page).await, StatusCode::NOT_FOUND);
    let before = s.state(&page).await;
    conflict(
        s.owner(&page, "visibility", json!({"visibility": "WORKSPACE"}))
            .await,
        "`expected`",
    );
    conflict(
        s.owner(
            &page,
            "visibility",
            json!({"visibility": "WORKSPACE", "expected": share("WORKSPACE")}),
        )
        .await,
        // The request names the state it wants as the one it read, and that is not the current one.
        "changed since you read it",
    );
    conflict(
        s.owner(
            &page,
            "access",
            json!({"visibility": "WORKSPACE", "participants": [s.manager()], "expected":
                {"visibility": "WORKSPACE", "participants": [s.manager()]}}),
        )
        .await,
        "changed since you read it",
    );
    assert_eq!(s.state(&page).await, before);
    assert_eq!(s.reads(&s.x_cookie, &page).await, StatusCode::NOT_FOUND);

    // With the current value the same widening is made.
    let (status, value) = s
        .owner(
            &page,
            "visibility",
            json!({"visibility": "WORKSPACE", "expected": share("RESTRICTED")}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(s.reads(&s.x_cookie, &page).await, StatusCode::OK);
}

/// Every change of one person's row, on every visibility, for a person inside the Project and one outside it: a
/// request without `expectedParticipants` is refused exactly when the person gains read, edit or manage.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_participant_change_without_a_read_is_refused_exactly_when_it_gives_something(
    pool: PgPool,
) {
    let s = Scene::new(pool).await;
    let (project, _) = new_project(&s.world, s.ws, "Inside").await;
    let (status, value) = api(
        &s.world,
        "PUT",
        &s.world.owner_cookie,
        &format!("/v1/projects/{project}/grants/{}", s.x),
        Some(json!({"role": "EDITOR"})),
    )
    .await;
    assert!(status.is_success(), "{value}");
    let page = s.page("RESTRICTED", vec![s.manager()]).await;
    let id: Uuid = page.parse().unwrap();
    let project: Uuid = project.parse().unwrap();
    let roles = [None, Some("VIEWER"), Some("EDITOR"), Some("MANAGER")];
    let mut wrong = Vec::new();
    for visibility in ["WORKSPACE", "PROJECT", "RESTRICTED"] {
        for (person, inside) in [(s.x, true), (s.y, false)] {
            for before in roles {
                for after in roles.into_iter().filter(|after| *after != before) {
                    sqlx::query("UPDATE penfii.doc_pages SET visibility=$2, scope_project_id=$3 WHERE id=$1")
                        .bind(id)
                        .bind(visibility)
                        .bind((visibility == "PROJECT").then_some(project))
                        .execute(&s.world.pool)
                        .await
                        .unwrap();
                    sqlx::query(
                        "DELETE FROM penfii.doc_page_participants WHERE page_id=$1 AND user_id<>$2",
                    )
                    .bind(id)
                    .bind(s.world.owner_id)
                    .execute(&s.world.pool)
                    .await
                    .unwrap();
                    if let Some(role) = before {
                        sqlx::query("INSERT INTO penfii.doc_page_participants(page_id,user_id,access_role) VALUES($1,$2,$3)")
                            .bind(id)
                            .bind(person)
                            .bind(role)
                            .execute(&s.world.pool)
                            .await
                            .unwrap();
                    }
                    // A plain member who did not make the page: what the rules of visibility.rs give them.
                    let rights = |role: Option<&str>| {
                        let read = visibility == "WORKSPACE"
                            || role.is_some()
                            || (visibility == "PROJECT" && inside);
                        let manage = role == Some("MANAGER");
                        [read, manage || (read && role != Some("VIEWER")), manage]
                    };
                    let gains = rights(before)
                        .iter()
                        .zip(rights(after))
                        .any(|(had, has)| !had && has);
                    let mut list = vec![s.manager()];
                    list.extend(after.map(|role| s.row(person, role)));
                    let (status, _) = s
                        .owner(&page, "participants", json!({"participants": list}))
                        .await;
                    let expected = if gains {
                        StatusCode::CONFLICT
                    } else {
                        StatusCode::OK
                    };
                    if status != expected {
                        wrong.push(format!(
                            "{visibility} inside={inside} {before:?} -> {after:?}: {status}"
                        ));
                    }
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_scope_change_without_a_read_is_refused_exactly_when_it_reaches_new_people(pool: PgPool) {
    let s = Scene::new(pool).await;
    let mut projects = Vec::new();
    for name in ["One", "Two"] {
        projects.push(new_project(&s.world, s.ws, name).await.0);
    }
    let mut teams = Vec::new();
    for name in ["Red", "Blue"] {
        let (status, team) = api(
            &s.world,
            "POST",
            &s.world.owner_cookie,
            &format!("/v1/workspaces/{}/teams", s.ws),
            Some(
                json!({"name": name, "members": [{"userId": s.world.owner_id, "role": "MANAGER"}]}),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{team}");
        let team = team["id"].as_str().unwrap().to_owned();
        for project in &projects {
            for (path, body) in [
                (format!("/v1/projects/{project}/teams/{team}"), json!({})),
                (
                    format!("/v1/projects/{project}/teams/{team}/participation"),
                    json!({"role": "EDITOR"}),
                ),
            ] {
                let (status, value) =
                    api(&s.world, "PUT", &s.world.owner_cookie, &path, Some(body)).await;
                assert!(status.is_success(), "{value}");
            }
        }
        teams.push(team);
    }
    let in_project = |project: usize, team: Option<usize>| {
        json!({"visibility": "PROJECT", "scopeProjectId": projects[project],
               "scopeTeamId": team.map(|t| teams[t].clone())})
    };
    let restricted = share("RESTRICTED");
    let workspace = share("WORKSPACE");
    let cases = [
        (restricted.clone(), in_project(0, None), true),
        (restricted.clone(), workspace.clone(), true),
        (in_project(0, None), workspace.clone(), true),
        (workspace.clone(), in_project(0, None), false),
        (workspace.clone(), restricted.clone(), false),
        (in_project(0, None), restricted.clone(), false),
        (in_project(0, None), in_project(1, None), true),
        (in_project(0, None), in_project(0, Some(0)), false),
        (in_project(0, Some(0)), in_project(0, None), true),
        (in_project(0, Some(0)), in_project(0, Some(1)), true),
        (in_project(0, Some(0)), in_project(1, Some(0)), true),
    ];
    for (from, to, widens) in cases {
        let page = s.page("RESTRICTED", vec![s.manager()]).await;
        let (status, value) = s
            .owner(&page, "visibility", {
                let mut body = from.clone();
                body["expected"] = restricted.clone();
                body
            })
            .await;
        assert_eq!(status, StatusCode::OK, "{from}: {value}");
        let before = s.state(&page).await;
        let (status, value) = s.owner(&page, "visibility", to.clone()).await;
        if widens {
            assert_eq!(status, StatusCode::CONFLICT, "{from} -> {to}: {value}");
            assert_eq!(s.state(&page).await, before, "{from} -> {to}");
        } else {
            assert_eq!(status, StatusCode::OK, "{from} -> {to}: {value}");
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn retries_order_mixed_lists_and_departed_people(pool: PgPool) {
    let s = Scene::new(pool).await;
    let old = vec![s.manager(), s.row(s.x, "EDITOR")];
    let page = s.page("RESTRICTED", old.clone()).await;

    // The same list in another order is what is there.
    let (status, value) = s
        .owner(
            &page,
            "participants",
            json!({"participants": [s.row(s.x, "EDITOR"), s.manager()]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(s.state(&page).await.2, 0);

    // A mixed change (one off, one on) gives the new person something.
    let mixed = vec![s.manager(), s.row(s.y, "VIEWER")];
    conflict(
        s.owner(
            &page,
            "participants",
            json!({"participants": mixed.clone()}),
        )
        .await,
        "expectedParticipants",
    );
    // The answer may be lost: the retry, with the now stale read, is a success that changes nothing.
    let body = json!({"participants": mixed, "expectedParticipants": old});
    for _ in 0..2 {
        let (status, value) = s.owner(&page, "participants", body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{value}");
    }
    assert_eq!(s.state(&page).await.2, 1, "one event");

    // A list read before somebody left the Workspace is a conflict, not a complaint about its contents.
    let old = vec![s.manager(), s.row(s.y, "VIEWER")];
    let (status, value) = api(
        &s.world,
        "DELETE",
        &s.world.owner_cookie,
        &format!("/v1/workspaces/{}/members/{}", s.ws, s.y),
        None,
    )
    .await;
    assert!(status.is_success(), "{value}");
    let before = s.state(&page).await;
    let stale = vec![s.manager(), s.row(s.x, "VIEWER"), s.row(s.y, "VIEWER")];
    conflict(
        s.owner(
            &page,
            "participants",
            json!({"participants": stale.clone()}),
        )
        .await,
        "expectedParticipants",
    );
    conflict(
        s.owner(
            &page,
            "participants",
            json!({"participants": stale, "expectedParticipants": old}),
        )
        .await,
        "changed since you read it",
    );
    assert_eq!(s.state(&page).await, before);
}

/// Removing a member keeps the participant row of whoever made the page. That person has nothing any more, so their
/// row must not make a revocation count as giving access.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn revoking_needs_no_read_when_the_pages_creator_has_left(pool: PgPool) {
    let s = Scene::new(pool).await;
    let made = make_doc(
        &s.world,
        &s.x_cookie,
        s.ws,
        "Theirs",
        json!({"visibility": "WORKSPACE", "participants": [s.row(s.x, "MANAGER"), s.manager(), s.row(s.y, "VIEWER")]}),
    )
    .await;
    let page = made["id"].as_str().unwrap().to_owned();
    let (status, value) = api(
        &s.world,
        "DELETE",
        &s.world.owner_cookie,
        &format!("/v1/workspaces/{}/members/{}", s.ws, s.x),
        None,
    )
    .await;
    assert!(status.is_success(), "{value}");
    assert!(
        s.state(&page).await.1.iter().any(|(user, _)| *user == s.x),
        "the creator's row stays"
    );

    let (status, value) = s
        .owner(&page, "visibility", json!({"visibility": "RESTRICTED"}))
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    let (status, value) = s
        .owner(
            &page,
            "participants",
            json!({"participants": [s.manager()]}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{value}");
    assert_eq!(s.reads(&s.y_cookie, &page).await, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn access_changes_share_and_people_together_or_not_at_all(pool: PgPool) {
    let s = Scene::new(pool).await;
    let old = vec![s.manager(), s.row(s.x, "MANAGER")];
    let page = s.page("WORKSPACE", old.clone()).await;
    let expected = json!({"visibility": "WORKSPACE", "participants": old});

    let (status, value) = s
        .owner(
            &page,
            "access",
            json!({"visibility": "RESTRICTED", "participants": old}),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "expected is required: {value}"
    );

    // A person who is not a member fails the whole change, the share too.
    let before = s.state(&page).await;
    let (status, value) = s
        .owner(
            &page,
            "access",
            json!({"visibility": "RESTRICTED", "participants": [s.manager(), s.row(Uuid::new_v4(), "EDITOR")],
                   "expected": expected}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{value}");
    assert_eq!(s.state(&page).await, before);
    // So does a narrower scope that would be left without a manager.
    let (status, value) = s
        .owner(
            &page,
            "access",
            json!({"visibility": "RESTRICTED", "participants": [], "expected": expected}),
        )
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{value}");
    assert_eq!(value["code"], "doc_manager_required");
    assert_eq!(s.state(&page).await, before);

    // Without the right to manage nothing is said about the state.
    let (status, value) = s
        .put(
            &s.y_cookie,
            &page,
            "access",
            json!({"visibility": "RESTRICTED", "participants": old, "expected": expected}),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{value}");

    // Taking oneself off answers nothing about the page, and sending it again is answered as for anyone who
    // cannot manage it.
    let mine =
        json!({"visibility": "RESTRICTED", "participants": [s.manager()], "expected": expected});
    let (status, value) = s.put(&s.x_cookie, &page, "access", mine.clone()).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{value}");
    assert_eq!(value, Value::Null);
    let after = s.state(&page).await;
    assert_eq!(after.2, 2, "the share and the people, one event each");
    let (status, value) = s.put(&s.x_cookie, &page, "access", mine.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{value}");
    // The same request from someone who still manages is what is there already.
    let (status, value) = s.owner(&page, "access", mine).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{value}");
    assert_eq!(s.state(&page).await, after);
}

/// The comparison is made after the page is locked: a request that waits behind a revocation sees it.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_request_waiting_for_the_page_is_judged_by_what_the_other_one_left(pool: PgPool) {
    let s = Scene::new(pool).await;
    let old = vec![s.manager(), s.row(s.x, "EDITOR")];
    let page = s.page("RESTRICTED", old.clone()).await;
    let id: Uuid = page.parse().unwrap();

    let mut first = s.world.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM penfii.doc_pages WHERE id=$1 FOR UPDATE")
        .bind(id)
        .execute(&mut *first)
        .await
        .unwrap();
    sqlx::query("DELETE FROM penfii.doc_page_participants WHERE page_id=$1 AND user_id=$2")
        .bind(id)
        .bind(s.x)
        .execute(&mut *first)
        .await
        .unwrap();

    let second = s.owner(
        &page,
        "participants",
        json!({"participants": [s.manager(), s.row(s.x, "MANAGER")], "expectedParticipants": old}),
    );
    tokio::pin!(second);
    loop {
        let waiting = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock')",
        )
        .fetch_one(&s.world.pool);
        tokio::select! {
            biased;
            answer = &mut second => panic!("answered without waiting for the page: {answer:?}"),
            waiting = waiting => if waiting.unwrap() { break },
        }
    }
    first.commit().await.unwrap();
    let answer = second.await;
    conflict(answer, "changed since you read it");
    assert_eq!(s.reads(&s.x_cookie, &page).await, StatusCode::NOT_FOUND);
}
