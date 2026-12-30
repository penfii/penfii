//! PFI-342: `ticket_list`, `board_get` and `work_list` read a page of a list in PostgreSQL. The answers are held to the
//! whole reads they replace (the Board and the Work dataset, which the web app still reads), and the cost to the page.

use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::{capture_logs, count_statements};
use crate::mcp_oauth::{Env, add_member, rest, setup, token_for};
use crate::mcp_support::{mcp_err, mcp_ok};
use penfii_core::scope::{self, Lens, ScopeTarget};
use penfii_core::work;

const SCOPES: &str = "workspace:read ticket:read plan:read";

struct Fixture {
    env: Env,
    token: String,
    member: Uuid,
    member_cookie: String,
    project: String,
}

async fn post(env: &Env, path: &str, body: Value) -> Value {
    let key = Uuid::new_v4().to_string();
    let reply = rest(env, "POST", path, &env.owner_cookie, Some(&key), Some(body)).await;
    assert!(reply.status.is_success(), "{path}: {}", reply.body);
    reply.body
}

async fn project(env: &Env, name: &str) -> String {
    let path = format!("/v1/workspaces/{}/projects", env.workspace_id);
    let made = post(env, &path, json!({"name": name, "teamIds": []})).await;
    made["id"].as_str().unwrap().to_owned()
}

async fn ticket(env: &Env, project: &str, body: Value) -> Value {
    post(env, &format!("/v1/projects/{project}/tickets"), body).await
}

async fn sql(env: &Env, text: &str, ids: &[&str]) {
    let mut query = sqlx::query(text);
    for id in ids {
        query = query.bind(id.parse::<Uuid>().unwrap());
    }
    query.execute(&env.pool).await.unwrap();
}

/// A member of the Workspace who reads the Project, with their token.
async fn fixture(pool: PgPool) -> Fixture {
    let env = setup(pool).await;
    let member_cookie = add_member(&env, "reader@penfii.test", "MEMBER").await;
    let member: Uuid =
        sqlx::query_scalar("SELECT id FROM penfii.users WHERE email='reader@penfii.test'")
            .fetch_one(&env.pool)
            .await
            .unwrap();
    let project = project(&env, "Pages").await;
    sql(
        &env,
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES($1,$2,'EDITOR')",
        &[&project, &member.to_string()],
    )
    .await;
    let token = token_for(&env, &member_cookie, SCOPES).await;
    Fixture {
        env,
        token,
        member,
        member_cookie,
        project,
    }
}

async fn web_board(f: &Fixture) -> Value {
    let path = format!("/v1/projects/{}/board", f.project);
    let reply = rest(&f.env, "GET", &path, &f.member_cookie, None, None).await;
    assert!(reply.status.is_success(), "{}", reply.body);
    reply.body
}

/// What `ticket_list` answered before: the Board's cards in order, filtered in the server's memory.
fn old_list(board: &Value, filter: &Value) -> Vec<Value> {
    let cards = board["columns"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|column| column["tickets"].as_array().unwrap());
    cards
        .filter(|t| {
            filter.as_object().unwrap().iter().all(|(name, want)| {
                let want_text = want.as_str().unwrap();
                match name.as_str() {
                    "labelId" => t["labels"]
                        .as_array()
                        .is_some_and(|labels| labels.iter().any(|l| l["id"] == *want)),
                    "text" => {
                        let needle = want_text.to_lowercase();
                        ["title", "key"].iter().any(|field| {
                            t[*field].as_str().unwrap().to_lowercase().contains(&needle)
                        })
                    }
                    field => t[field] == *want,
                }
            })
        })
        .map(|t| {
            let mut summary = serde_json::Map::new();
            for field in [
                "id",
                "key",
                "title",
                "hierarchyKind",
                "parentId",
                "statusId",
                "assigneeId",
                "assigneeName",
                "priority",
                "dueOn",
                "labels",
                "sprint",
                "childSummary",
                "revisionNo",
                "updatedAt",
            ] {
                summary.insert(
                    field.to_owned(),
                    t.get(field).cloned().unwrap_or(Value::Null),
                );
            }
            Value::Object(summary)
        })
        .collect()
}

/// Every item of a list, page after page, each page saying the same total.
async fn pages(f: &Fixture, filter: &Value, limit: i64) -> (Vec<Value>, i64) {
    let mut items = Vec::new();
    let mut cursor = Value::Null;
    let mut total = None;
    loop {
        let mut args = filter.clone();
        args["projectId"] = json!(f.project);
        args["limit"] = json!(limit);
        args["cursor"] = cursor.clone();
        let page = mcp_ok(&f.env, &f.token, "ticket_list", args).await;
        let said = page["total"].as_i64().unwrap();
        assert_eq!(*total.get_or_insert(said), said);
        let shown = page["items"].as_array().unwrap();
        assert!(shown.len() as i64 <= limit);
        items.extend(shown.iter().cloned());
        cursor = page["nextCursor"].clone();
        if cursor.is_null() {
            return (items, said);
        }
        assert!(!shown.is_empty(), "a cursor after an empty page");
    }
}

/// Private and public channels, subtasks, labels, a retired State and label, archived, trashed, mirrored, unranked
/// and tied cards.
async fn mixed_data(f: &Fixture) -> Vec<Value> {
    let env = &f.env;
    let project_id = f.project.clone();
    let owner = env.owner_id.to_string();
    let member = f.member.to_string();
    let channel = |name: &str, visibility: &str| {
        let body = json!({"name": name, "visibility": visibility, "teamId": null, "projectId": project_id});
        let path = format!("/v1/workspaces/{}/channels", env.workspace_id);
        async move {
            post(env, &path, body).await["id"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    };
    let open = channel("pages-open", "PUBLIC").await;
    let joined = channel("pages-in", "PRIVATE").await;
    let closed = channel("pages-out", "PRIVATE").await;
    sql(
        env,
        "INSERT INTO penfii.channel_members(channel_id,user_id,role) VALUES($1,$2,'MEMBER')",
        &[&joined, &member],
    )
    .await;
    let states: Vec<String> = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 ORDER BY position,id",
    )
    .bind(project_id.parse::<Uuid>().unwrap())
    .fetch_all(&env.pool)
    .await
    .unwrap()
    .iter()
    .map(Uuid::to_string)
    .collect();
    assert!(states.len() >= 3, "{states:?}");
    let label = |name: &str| {
        let body = json!({"name": name, "color": "#2563eb"});
        let path = format!("/v1/projects/{project_id}/labels");
        async move {
            post(env, &path, body).await["id"]
                .as_str()
                .unwrap()
                .to_owned()
        }
    };
    let kept = label("kept").await;
    let gone = label("gone").await;

    let epic = ticket(
        env,
        &project_id,
        json!({"title": "Epic ALPHA", "hierarchyKind": "EPIC"}),
    )
    .await;
    let epic_id = epic["id"].as_str().unwrap().to_owned();
    let titles = [
        "alpha 100% done",
        "a_b joined",
        "axb apart",
        "100 percent",
        "배포 일정",
        "Beta",
        "gamma",
        "delta",
        "epsilon",
        "zeta",
        "eta",
        "theta",
        "iota",
        "kappa",
        "lambda",
        "mu",
        "nu",
        "xi",
    ];
    let mut made = vec![epic];
    for (n, title) in titles.iter().enumerate() {
        let channel = match n % 6 {
            1 => Some(&open),
            2 => Some(&joined),
            3 => Some(&closed),
            _ => None,
        };
        let priority = [
            None,
            Some("LOW"),
            Some("MEDIUM"),
            Some("HIGH"),
            Some("URGENT"),
        ][n % 5];
        let assignee = [None, Some(&owner), Some(&member)][n % 3];
        let body = json!({
            "title": title,
            "hierarchyKind": "TASK",
            "parentId": (n % 2 == 0).then_some(&epic_id),
            "channelId": channel,
            "priority": priority,
            "assigneeId": assignee,
        });
        made.push(ticket(env, &project_id, body).await);
    }
    let id = |n: usize| made[n]["id"].as_str().unwrap().to_owned();
    // Subtasks of a Task. One is then put in a channel the reader is not in, which the parent's child counts leave out.
    let mut subs = Vec::new();
    for n in 0..3 {
        let body =
            json!({"title": format!("sub {n}"), "hierarchyKind": "SUBTASK", "parentId": id(1)});
        subs.push(
            ticket(env, &project_id, body).await["id"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    sql(
        env,
        "UPDATE penfii.tickets SET channel_id=$2 WHERE id=$1",
        &[&subs[1], &closed],
    )
    .await;
    for n in 1..made.len() {
        sql(
            env,
            "UPDATE penfii.tickets SET status_id=$2 WHERE id=$1",
            &[&id(n), &states[n % 3]],
        )
        .await;
    }
    for n in [2, 5, 8, 11] {
        sql(
            env,
            "INSERT INTO penfii.ticket_labels(ticket_id,label_id) VALUES($1,$2)",
            &[&id(n), &kept],
        )
        .await;
        sql(
            env,
            "INSERT INTO penfii.ticket_labels(ticket_id,label_id) VALUES($1,$2)",
            &[&id(n + 1), &gone],
        )
        .await;
    }
    sql(
        env,
        "UPDATE penfii.labels SET retired_at=now() WHERE id=$1",
        &[&gone],
    )
    .await;
    sql(
        env,
        "UPDATE penfii.tickets SET archived_at=now() WHERE id=$1",
        &[&id(14)],
    )
    .await;
    sql(
        env,
        "UPDATE penfii.tickets SET trashed_at=now(), trashed_by=$2 WHERE id=$1",
        &[&id(15), &owner],
    )
    .await;
    // Unranked cards stand last, by when they were made; tied ranks by that too.
    sql(
        env,
        "DELETE FROM penfii.project_ticket_order WHERE ticket_id IN ($1,$2)",
        &[&id(4), &id(10)],
    )
    .await;
    sql(
        env,
        "UPDATE penfii.project_ticket_order SET sort_key=10 WHERE ticket_id IN ($1,$2)",
        &[&id(12), &id(7)],
    )
    .await;
    // A State that was retired is no column: its Tickets are on no list of the Board.
    let other = project(env, "Elsewhere").await;
    let foreign = ticket(
        env,
        &other,
        json!({"title": "mirrored alpha", "hierarchyKind": "TASK"}),
    )
    .await;
    post(
        env,
        &format!("/v1/tickets/{}/mirrors", foreign["id"].as_str().unwrap()),
        json!({"projectId": project_id, "statusId": states[0]}),
    )
    .await;
    let retired = states.last().unwrap().clone();
    sql(
        env,
        "UPDATE penfii.tickets SET status_id=$2 WHERE id=$1",
        &[&id(16), &retired],
    )
    .await;
    sql(
        env,
        "UPDATE penfii.workflow_statuses SET retired_at=now() WHERE id=$1",
        &[&retired],
    )
    .await;

    let mut filters = vec![json!({})];
    for state in &states {
        filters.push(json!({"statusId": state}));
    }
    filters.extend([
        json!({"assigneeId": owner}),
        json!({"assigneeId": member}),
        json!({"parentId": epic_id}),
        json!({"parentId": id(1)}),
        json!({"labelId": kept}),
        json!({"labelId": gone}),
    ]);
    for priority in ["LOW", "MEDIUM", "HIGH", "URGENT"] {
        filters.push(json!({"priority": priority}));
    }
    for kind in ["EPIC", "TASK", "SUBTASK"] {
        filters.push(json!({"hierarchyKind": kind}));
    }
    for text in [
        "ALPHA",
        "%",
        "_",
        "a_b",
        "100%",
        "배포",
        "pag-0",
        " ",
        "nothing here",
    ] {
        filters.push(json!({"text": text}));
    }
    filters.extend([
        json!({"statusId": states[1], "hierarchyKind": "TASK"}),
        json!({"assigneeId": member, "text": "a"}),
        json!({"parentId": epic_id, "priority": "LOW", "text": "a"}),
    ]);
    filters
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn ticket_list_answers_what_the_whole_board_filtered_in_memory_answered(pool: PgPool) {
    let f = fixture(pool).await;
    let filters = mixed_data(&f).await;
    let board = web_board(&f).await;
    let all = old_list(&board, &json!({}));
    assert!(all.len() > 12, "{}", all.len());
    let mut non_empty = 0;
    for filter in &filters {
        let expected = old_list(&board, filter);
        non_empty += usize::from(!expected.is_empty());
        for limit in [3, 50] {
            let (items, total) = pages(&f, filter, limit).await;
            assert_eq!(total as usize, expected.len(), "{filter}");
            assert_eq!(items, expected, "{filter} limit {limit}");
        }
    }
    assert!(
        non_empty > 20,
        "the data does not exercise the filters: {non_empty}"
    );
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn board_get_answers_the_whole_board_cut_per_column(pool: PgPool) {
    let f = fixture(pool).await;
    mixed_data(&f).await;
    let project_id: Uuid = f.project.parse().unwrap();
    let whole = work::full_board(&f.env.pool, project_id, f.member)
        .await
        .unwrap();
    let states: Vec<Uuid> = whole.states.iter().map(|s| s.id).collect();
    for per_column in [1, 3, 50] {
        for state in [None, Some(states[0]), Some(Uuid::new_v4())] {
            let mut expected = serde_json::to_value(&whole).unwrap();
            let columns = expected["columns"].as_array_mut().unwrap();
            if let Some(state) = state {
                columns.retain(|c| c["stateId"] == state.to_string());
            }
            for column in columns.iter_mut() {
                column["tickets"]
                    .as_array_mut()
                    .unwrap()
                    .truncate(per_column);
            }
            let got = work::board_top(&f.env.pool, project_id, f.member, per_column as i64, state)
                .await
                .unwrap();
            assert_eq!(
                serde_json::to_value(&got).unwrap(),
                expected,
                "{per_column} {state:?}"
            );
        }
    }
    let answer = mcp_ok(
        &f.env,
        &f.token,
        "board_get",
        json!({"projectId": f.project, "perColumnLimit": 2}),
    )
    .await;
    for column in answer["columns"].as_array().unwrap() {
        let returned = column["ticketsReturned"].as_i64().unwrap();
        assert_eq!(returned, column["tickets"].as_array().unwrap().len() as i64);
        assert_eq!(
            column["ticketsTruncated"] == true,
            column["ticketCount"].as_i64().unwrap() > returned,
            "{column}"
        );
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn work_list_pages_are_the_work_dataset(pool: PgPool) {
    let f = fixture(pool).await;
    mixed_data(&f).await;
    sql(
        &f.env,
        "INSERT INTO penfii.subscriptions(user_id,target_kind,target_id,mode,workspace_id)
         SELECT $1,'TICKET',id,'EXPLICIT',workspace_id FROM penfii.tickets WHERE project_id=$2 AND priority IS NOT NULL
         ON CONFLICT DO NOTHING",
        &[&f.member.to_string(), &f.project],
    )
    .await;
    let target = ScopeTarget::Workspace(f.env.workspace_id);
    let project_id: Uuid = f.project.parse().unwrap();
    for lens in [Lens::All, Lens::Assigned, Lens::Created, Lens::Watching] {
        for only in [vec![], vec![project_id], vec![Uuid::new_v4()]] {
            let whole = scope::scope_dataset(&f.env.pool, f.member, target, lens, &only)
                .await
                .unwrap();
            let mut tickets = Vec::new();
            let mut cursor: Option<String> = None;
            loop {
                let page = scope::scope_page(
                    &f.env.pool,
                    f.member,
                    target,
                    lens,
                    &only,
                    4,
                    cursor.as_deref(),
                )
                .await
                .unwrap();
                assert_eq!(page.total as usize, whole.tickets.len(), "{lens:?}");
                assert_eq!(page.truncated, whole.truncated);
                assert_eq!(
                    serde_json::to_value(&page.projects).unwrap(),
                    serde_json::to_value(&whole.projects).unwrap()
                );
                tickets.extend(page.tickets);
                cursor = page.next_cursor;
                if cursor.is_none() {
                    break;
                }
            }
            assert_eq!(
                serde_json::to_value(&tickets).unwrap(),
                serde_json::to_value(&whole.tickets).unwrap(),
                "{lens:?} {only:?}"
            );
            if only.is_empty() && lens == Lens::All {
                assert!(tickets.len() > 12, "{}", tickets.len());
            }
        }
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_cursor_belongs_to_one_list_and_no_longer_reads_after_the_role_is_gone(pool: PgPool) {
    let f = fixture(pool).await;
    mixed_data(&f).await;
    let base = json!({"projectId": f.project, "limit": 3});
    let first = mcp_ok(&f.env, &f.token, "ticket_list", base.clone()).await;
    let cursor = first["nextCursor"].as_str().unwrap().to_owned();
    let work_args = json!({"workspaceId": f.env.workspace_id, "limit": 3});
    let work_first = mcp_ok(&f.env, &f.token, "work_list", work_args.clone()).await;
    let work_cursor = work_first["nextCursor"].as_str().unwrap().to_owned();

    let with = |base: &Value, name: &str, value: &str| {
        let mut args = base.clone();
        args[name] = json!(value);
        args
    };
    // A number is what the tools took before; the others are cursors of another list or of none.
    for wrong in ["3", "20", "1234", "not-a-cursor", &work_cursor] {
        let code = mcp_err(
            &f.env,
            &f.token,
            "ticket_list",
            with(&base, "cursor", wrong),
        )
        .await;
        assert_eq!(code, "invalid_arguments", "{wrong}");
    }
    let other = with(&with(&base, "cursor", &cursor), "text", "a");
    assert_eq!(
        mcp_err(&f.env, &f.token, "ticket_list", other).await,
        "invalid_arguments"
    );
    for wrong in ["3", &cursor] {
        let code = mcp_err(
            &f.env,
            &f.token,
            "work_list",
            with(&work_args, "cursor", wrong),
        )
        .await;
        assert_eq!(code, "invalid_arguments", "{wrong}");
    }
    let other = with(&with(&work_args, "cursor", &work_cursor), "lens", "CREATED");
    assert_eq!(
        mcp_err(&f.env, &f.token, "work_list", other).await,
        "invalid_arguments"
    );
    // A cursor of the right list with a value the database cannot take is refused in the same way.
    for (tool, args, cursor, key) in [
        ("ticket_list", &base, &cursor, 3),
        ("work_list", &work_args, &work_cursor, 2),
    ] {
        for (at, value) in [
            (key, "abc"),
            (key, "1e999999"),
            (key + 1, "-4800-01-01T00:00:00Z"),
        ] {
            let mut forged: Value = serde_json::from_slice(&hex::decode(cursor).unwrap()).unwrap();
            forged["p"][at] = json!(value);
            let forged = with(args, "cursor", &hex::encode(forged.to_string()));
            let code = mcp_err(&f.env, &f.token, tool, forged).await;
            assert_eq!(code, "invalid_arguments", "{tool} {value}");
        }
    }
    // Another page size reads on from the same place.
    let mut wider = with(&base, "cursor", &cursor);
    wider["limit"] = json!(5);
    mcp_ok(&f.env, &f.token, "ticket_list", wider).await;

    sql(
        &f.env,
        "DELETE FROM penfii.project_user_grants WHERE user_id=$1",
        &[&f.member.to_string()],
    )
    .await;
    let next = with(&base, "cursor", &cursor);
    assert_eq!(
        mcp_err(&f.env, &f.token, "ticket_list", next).await,
        "not_found"
    );
    assert_eq!(
        mcp_err(
            &f.env,
            &f.token,
            "board_get",
            json!({"projectId": f.project})
        )
        .await,
        "not_found"
    );
    let after = mcp_ok(
        &f.env,
        &f.token,
        "work_list",
        with(&work_args, "cursor", &work_cursor),
    )
    .await;
    assert_eq!(after["tickets"], json!([]), "{after}");
}

/// The order of a move against two pages is chosen here: the move happens between them.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_move_between_two_pages_repeats_or_misses_only_what_moved(pool: PgPool) {
    let f = fixture(pool).await;
    let mut ids = Vec::new();
    for n in 0..9 {
        let made = ticket(
            &f.env,
            &f.project,
            json!({"title": format!("m{n}"), "hierarchyKind": "TASK"}),
        )
        .await;
        ids.push(made["id"].as_str().unwrap().to_owned());
    }
    let done: String = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM penfii.workflow_statuses WHERE project_id=$1 ORDER BY position DESC LIMIT 1",
    )
    .bind(f.project.parse::<Uuid>().unwrap())
    .fetch_one(&f.env.pool)
    .await
    .unwrap()
    .to_string();
    let args = json!({"projectId": f.project, "limit": 3});
    let first = mcp_ok(&f.env, &f.token, "ticket_list", args.clone()).await;
    // The last card of the page, which the cursor was made from, and one not yet read move.
    sql(
        &f.env,
        "UPDATE penfii.tickets SET status_id=$2 WHERE id=$1",
        &[&ids[2], &done],
    )
    .await;
    sql(
        &f.env,
        "UPDATE penfii.project_ticket_order SET sort_key=1 WHERE ticket_id=$1",
        &[&ids[7]],
    )
    .await;
    let mut seen = Vec::new();
    let mut page = first;
    loop {
        seen.extend(
            page["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["id"].as_str().unwrap().to_owned()),
        );
        if page["nextCursor"].is_null() {
            break;
        }
        let mut next = args.clone();
        next["cursor"] = page["nextCursor"].clone();
        page = mcp_ok(&f.env, &f.token, "ticket_list", next).await;
    }
    let expected: Vec<String> = [0, 1, 2, 3, 4, 5, 6, 8, 2].map(|n| ids[n].clone()).to_vec();
    assert_eq!(seen, expected);
}

/// `count` live Tickets written directly, ranked, each with a description and every tenth a child of the first.
async fn bulk(f: &Fixture, project: &str, count: i64) {
    let seed = ticket(
        &f.env,
        project,
        json!({"title": "seed", "hierarchyKind": "TASK"}),
    )
    .await;
    sqlx::query(
        "WITH made AS (
             INSERT INTO penfii.tickets(id,workspace_id,project_id,public_key,title,hierarchy_kind,status_id,created_by,requester_id,priority,project_sequence,description_md,parent_id,updated_at)
             SELECT gen_random_uuid(), t.workspace_id, t.project_id, 'B' || left(t.project_id::text, 4) || '-' || n, 'bulk ' || n,
                    CASE WHEN n % 10 = 0 THEN 'SUBTASK' ELSE 'TASK' END, t.status_id, t.created_by, t.requester_id, t.priority, 100 + n,
                    repeat('a line of the description. ', 40), CASE WHEN n % 10 = 0 THEN t.id END, now() - n * interval '1 second'
             FROM penfii.tickets t, generate_series(1, $2) n WHERE t.id = $1
             RETURNING id, project_id, project_sequence)
         INSERT INTO penfii.project_ticket_order(ticket_id,project_id,sort_key)
         SELECT id, project_id, project_sequence * 1024 FROM made",
    )
    .bind(seed["id"].as_str().unwrap().parse::<Uuid>().unwrap())
    .bind(count - 1)
    .execute(&f.env.pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE").execute(&f.env.pool).await.unwrap();
}

struct Cost {
    answer: Value,
    statements: usize,
    rows: u64,
    /// Rows of the statements that read descriptions.
    bodies: u64,
}

async fn cost(f: &Fixture, tool: &str, args: Value) -> Cost {
    let logs = capture_logs();
    let (answer, statements) = count_statements(mcp_ok(&f.env, &f.token, tool, args)).await;
    let (mut rows, mut bodies) = (0, 0);
    for line in logs.lines() {
        let Some(found) = line.split("rows_returned=").nth(1) else {
            continue;
        };
        let found: u64 = found.split_whitespace().next().unwrap().parse().unwrap();
        rows += found;
        if line.contains("t.description_md") {
            bodies += found;
        }
    }
    Cost {
        answer,
        statements,
        rows,
        bodies,
    }
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_page_costs_the_same_for_ten_tickets_and_for_three_thousand(pool: PgPool) {
    let f = fixture(pool).await;
    let small = f.project.clone();
    bulk(&f, &small, 30).await;
    let large = project(&f.env, "Large").await;
    sql(
        &f.env,
        "INSERT INTO penfii.project_user_grants(project_id,user_id,role) VALUES($1,$2,'VIEWER')",
        &[&large, &f.member.to_string()],
    )
    .await;
    bulk(&f, &large, 3000).await;

    // The first call of a token also writes down that it was used.
    mcp_ok(&f.env, &f.token, "ticket_list", json!({"projectId": small})).await;
    let little = cost(&f, "ticket_list", json!({"projectId": small})).await;
    let much = cost(&f, "ticket_list", json!({"projectId": large})).await;
    assert_eq!(much.answer["total"], 3000);
    assert_eq!(much.answer["items"].as_array().unwrap().len(), 20);
    assert_eq!(much.statements, little.statements);
    assert!(much.rows > 20 && much.rows <= 150, "{} rows", much.rows);

    let board = cost(
        &f,
        "board_get",
        json!({"projectId": large, "perColumnLimit": 20}),
    )
    .await;
    let cards: u64 = board.answer["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["ticketsReturned"].as_u64().unwrap())
        .sum();
    assert_eq!(cards, 20);
    assert!(
        board.bodies > 0 && board.bodies <= cards,
        "{} bodies for {cards} cards",
        board.bodies
    );
    assert!(board.rows <= 150, "{} rows", board.rows);

    let work = cost(&f, "work_list", json!({"workspaceId": f.env.workspace_id})).await;
    assert_eq!(work.answer["total"], 1000);
    assert_eq!(work.answer["datasetTruncated"], true);
    assert!(work.bodies <= 20, "{} bodies", work.bodies);
    assert!(work.rows <= 150, "{} rows", work.rows);
}
