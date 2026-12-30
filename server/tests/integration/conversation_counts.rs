//! PFI-220: the unread counts of the Space listing and of the small read equal what the earlier computation gave, over a
//! mixed Workspace, and the channel rule written over `project_participants` says what `penfii.in_share_scope` says.

use std::collections::BTreeMap;

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::common::{Env, Person};

/// The earlier listing: which channels a person reads (0009's function, kept here as `public.earlier_scope`), which of
/// them count, and the earlier count. A channel that does not count, or is archived with or without its Project, is 0.
const EARLIER_CHANNELS: &str = "
SELECT ch.id,
    CASE WHEN ((cm.user_id IS NOT NULL AND (ch.project_id IS NULL OR public.earlier_scope(ch.project_id, ch.team_id, $2)))
               OR (ch.visibility = 'PUBLIC' AND ch.project_id IS NOT NULL))
          AND ch.archived_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.archived_at IS NOT NULL)
    THEN (SELECT count(*) FROM penfii.messages m
          LEFT JOIN penfii.conversation_reads r ON r.conversation_id = m.conversation_id AND r.user_id = $2
          WHERE m.conversation_id = ch.id AND m.thread_root_id IS NULL AND m.deleted_at IS NULL AND m.author_id <> $2
            AND m.stream_seq > COALESCE(r.manual_unread_from_seq - 1, r.read_through_seq, 0))
    ELSE 0 END
FROM penfii.channels ch
JOIN penfii.conversations c ON c.id = ch.id
LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
WHERE c.workspace_id = $1
  AND ch.trashed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.trashed_at IS NOT NULL)
  AND ((cm.user_id IS NOT NULL AND (ch.project_id IS NULL OR public.earlier_scope(ch.project_id, ch.team_id, $2)))
       OR (ch.visibility = 'PUBLIC' AND ((ch.project_id IS NULL AND ch.team_id IS NULL)
                                         OR public.earlier_scope(ch.project_id, ch.team_id, $2))))";

const EARLIER_DMS: &str = "
SELECT d.conversation_id,
    (SELECT count(*) FROM penfii.messages m
     LEFT JOIN penfii.conversation_reads r ON r.conversation_id = m.conversation_id AND r.user_id = $2
     WHERE m.conversation_id = d.conversation_id AND m.thread_root_id IS NULL AND m.deleted_at IS NULL AND m.author_id <> $2
       AND m.stream_seq > COALESCE(r.manual_unread_from_seq - 1, r.read_through_seq, 0))
FROM penfii.dm_members d
JOIN penfii.conversations c ON c.id = d.conversation_id
WHERE c.workspace_id = $1 AND d.user_id = $2";

/// What a user socket of v0.8.0 asked for itself: the conversations whose unread messages the person's side list counts.
const EARLIER_COUNTED: &str = "
SELECT ch.id
FROM penfii.channels ch
JOIN penfii.conversations c ON c.id = ch.id
JOIN penfii.workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
LEFT JOIN penfii.channel_members cm ON cm.channel_id = ch.id AND cm.user_id = $2
WHERE ch.id = ANY($1) AND ch.trashed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM penfii.projects p WHERE p.id = ch.project_id AND p.trashed_at IS NOT NULL)
  AND ((cm.user_id IS NOT NULL AND (ch.project_id IS NULL OR public.earlier_scope(ch.project_id, ch.team_id, $2)))
       OR (ch.visibility = 'PUBLIC' AND ch.project_id IS NOT NULL
           AND public.earlier_scope(ch.project_id, ch.team_id, $2)))
UNION ALL
SELECT c.id FROM penfii.dm_members me
JOIN penfii.conversations c ON c.id = me.conversation_id
JOIN penfii.workspace_members wm ON wm.workspace_id = c.workspace_id AND wm.user_id = $2 AND wm.state = 'ACTIVE'
WHERE me.conversation_id = ANY($1) AND me.user_id = $2";

async fn made(env: &Env, path: &str, body: Value) -> Uuid {
    let reply = env.call(&env.owner, "POST", path, Some(body)).await;
    assert_eq!(reply.status, StatusCode::CREATED, "{path}: {}", reply.body);
    reply.body["id"].as_str().unwrap().parse().unwrap()
}

async fn team(env: &Env, name: &str, members: &[Uuid]) -> Uuid {
    let members: Vec<Value> = std::iter::once(json!({"userId": env.owner.id, "role": "MANAGER"}))
        .chain(
            members
                .iter()
                .map(|id| json!({"userId": id, "role": "MEMBER"})),
        )
        .collect();
    let path = format!("/v1/workspaces/{}/teams", env.ws);
    made(env, &path, json!({"name": name, "members": members})).await
}

async fn run(pool: &PgPool, sql: &str, ids: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for id in ids {
        query = query.bind(id);
    }
    query.execute(pool).await.unwrap();
}

struct Mixed {
    env: Env,
    people: Vec<Person>,
    teams: Vec<Uuid>,
    projects: Vec<Uuid>,
}

/// Projects reached through a Team, a grant and a group, one archived and one in the trash; public and private channels of
/// each and of none, a Team's channel, archived, trashed and muted ones, two direct messages; memberships that are
/// joined, not joined and left behind; messages with replies, deletions and own ones; every kind of read position.
async fn mixed(pool: PgPool) -> Mixed {
    let env = Env::new(pool.clone()).await;
    let alice = env.person("alice", "MEMBER").await;
    let bob = env.person("bob", "MEMBER").await;
    let carol = env.person("carol", "MEMBER").await;
    let dave = env.person("dave", "MEMBER").await;
    let ws = env.ws;
    let delivery = team(&env, "delivery", &[alice.id]).await;
    let inner = team(&env, "inner", &[alice.id, dave.id]).await;
    let system = team(&env, "system", &[dave.id]).await;

    let mut projects = Vec::new();
    for (name, prefix) in [
        ("team", "TEA"),
        ("grant", "GRA"),
        ("group", "GRO"),
        ("old", "OLD"),
        ("gone", "GON"),
    ] {
        let path = format!("/v1/workspaces/{ws}/projects");
        let body = json!({"name": name, "teamIds": [delivery], "ticketPrefix": prefix});
        projects.push(made(&env, &path, body).await);
    }
    let mut channels = Vec::new();
    let path = format!("/v1/workspaces/{ws}/channels");
    for (i, project) in projects.iter().enumerate() {
        for visibility in ["PUBLIC", "PRIVATE"] {
            let name = format!("p{i}-{}", visibility.to_lowercase());
            let body = json!({"name": name, "visibility": visibility, "projectId": project});
            channels.push(made(&env, &path, body).await);
        }
    }
    let plain = ["open", "closed", "archived", "trashed", "muted"];
    for name in plain {
        let visibility = if name == "closed" {
            "PRIVATE"
        } else {
            "PUBLIC"
        };
        channels.push(made(&env, &path, json!({"name": name, "visibility": visibility})).await);
    }
    let inner_channel = made(
        &env,
        &path,
        json!({"name": "inner", "visibility": "PUBLIC", "projectId": projects[0]}),
    )
    .await;
    channels.push(inner_channel);
    run(
        &pool,
        "UPDATE penfii.channels SET team_id = $2 WHERE id = $1",
        &[inner_channel, inner],
    )
    .await;

    // Who takes part: Team (alice) in every Project but the grant and group ones, bob by grant, carol by a group's own
    // member and dave by the group's system Team.
    for project in [projects[0], projects[3], projects[4]] {
        run(
            &pool,
            "UPDATE penfii.project_teams SET access_role = 'EDITOR' WHERE project_id = $1",
            &[project],
        )
        .await;
    }
    run(
        &pool,
        "UPDATE penfii.project_teams SET access_role = NULL WHERE project_id = $1",
        &[projects[1]],
    )
    .await;
    run(
        &pool,
        "UPDATE penfii.project_teams SET access_role = NULL WHERE project_id = $1",
        &[projects[2]],
    )
    .await;
    run(&pool, "INSERT INTO penfii.project_user_grants (project_id, user_id, role) VALUES ($1, $2, 'VIEWER') ON CONFLICT DO NOTHING", &[projects[1], bob.id]).await;
    let group = Uuid::new_v4();
    run(&pool, "INSERT INTO penfii.groups (id, workspace_id, name, system_team_id) VALUES ($1, $2, 'g', $3)", &[group, ws, system]).await;
    run(
        &pool,
        "INSERT INTO penfii.group_members (group_id, user_id) VALUES ($1, $2)",
        &[group, carol.id],
    )
    .await;
    run(&pool, "INSERT INTO penfii.project_group_grants (project_id, group_id, role) VALUES ($1, $2, 'VIEWER')", &[projects[2], group]).await;

    let mut conversations = channels.clone();
    let people = vec![env.owner.clone(), alice, bob, carol, dave];
    for (a, b) in [(1, 2), (1, 0)] {
        let path = format!("/v1/workspaces/{ws}/dms");
        let reply = env
            .call(
                &people[a],
                "POST",
                &path,
                Some(json!({"userIds": [people[a].id, people[b].id]})),
            )
            .await;
        assert!(reply.status.is_success(), "{}", reply.body);
        conversations.push(reply.body["id"].as_str().unwrap().parse().unwrap());
    }

    // Memberships: two thirds of the channel and person pairs, whether or not the person still takes part.
    for (i, channel) in channels.iter().enumerate() {
        for (j, person) in people.iter().enumerate() {
            if (i + j) % 3 != 0 {
                run(&pool, "INSERT INTO penfii.channel_members (channel_id, user_id, role) VALUES ($1, $2, 'MEMBER') ON CONFLICT DO NOTHING", &[*channel, person.id]).await;
            }
        }
    }
    let ids: Vec<Uuid> = people.iter().map(|p| p.id).collect();
    for (i, conversation) in conversations.iter().enumerate() {
        // The first direct message's latest message is deleted, so the preview is an earlier one.
        sqlx::query(
            "INSERT INTO penfii.messages (id, conversation_id, stream_seq, author_id, body_schema_version, body, body_md, deleted_at)
             SELECT gen_random_uuid(), $1, g, ($2::uuid[])[1 + (g + $3) % 5], 1, '{}'::jsonb, 'line ' || g,
                    CASE WHEN g % 6 = 0 THEN now() END
             FROM generate_series(1, 12 + $3 % 7) g",
        )
        .bind(conversation)
        .bind(&ids)
        .bind(i32::try_from(i).unwrap())
        .execute(&pool)
        .await
        .unwrap();
        run(&pool, "UPDATE penfii.messages m SET thread_root_id = f.id FROM penfii.messages f WHERE m.conversation_id = $1 AND f.conversation_id = $1 AND f.stream_seq = 1 AND m.stream_seq % 5 = 0", &[*conversation]).await;
        run(&pool, "UPDATE penfii.conversations SET last_message_seq = (SELECT max(stream_seq) FROM penfii.messages WHERE conversation_id = $1) WHERE id = $1", &[*conversation]).await;
        for (j, person) in people.iter().enumerate() {
            let (read_through, manual): (i64, Option<i64>) = match (i + j) % 4 {
                0 => continue,
                1 => (4, None),
                2 => (12, Some(3)),
                _ => (10, None),
            };
            sqlx::query("INSERT INTO penfii.conversation_reads (conversation_id, user_id, read_through_seq, manual_unread_from_seq) VALUES ($1, $2, $3, $4) ON CONFLICT (conversation_id, user_id) DO UPDATE SET read_through_seq = $3, manual_unread_from_seq = $4")
                .bind(conversation)
                .bind(person.id)
                .bind(read_through)
                .bind(manual)
                .execute(&pool)
                .await
                .unwrap();
        }
    }

    // Archived and trashed after everything was written.
    let at = |name: &str| channels[10 + plain.iter().position(|p| *p == name).unwrap()];
    let owner = people[0].id;
    run(
        &pool,
        "UPDATE penfii.channels SET archived_at = now(), archived_by = $2 WHERE id = $1",
        &[at("archived"), owner],
    )
    .await;
    run(
        &pool,
        "UPDATE penfii.channels SET trashed_at = now(), trashed_by = $2 WHERE id = $1",
        &[at("trashed"), owner],
    )
    .await;
    run(
        &pool,
        "UPDATE penfii.projects SET archived_at = now(), archived_by = $2 WHERE id = $1",
        &[projects[3], owner],
    )
    .await;
    run(
        &pool,
        "UPDATE penfii.projects SET trashed_at = now(), trashed_by = $2 WHERE id = $1",
        &[projects[4], owner],
    )
    .await;
    for person in &people[1..3] {
        let reply = env
            .call(
                person,
                "PUT",
                &format!("/v1/channels/{}/mute", at("muted")),
                Some(json!({"muted": true})),
            )
            .await;
        assert!(reply.status.is_success(), "{}", reply.body);
    }

    Mixed {
        env,
        people,
        teams: vec![delivery, inner, system],
        projects,
    }
}

fn by_id(rows: &Value, id: &str, values: &[&str]) -> BTreeMap<Uuid, Vec<Value>> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| {
            let key = row[id].as_str().unwrap().parse().unwrap();
            (key, values.iter().map(|v| row[*v].clone()).collect())
        })
        .collect()
}

async fn counts(env: &Env, who: &Person, ws: Uuid, ids: &[Uuid]) -> (StatusCode, Value) {
    let path = format!("/v1/workspaces/{ws}/conversation-counts");
    let reply = env
        .call(who, "POST", &path, Some(json!({"conversationIds": ids})))
        .await;
    (reply.status, reply.body)
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn counts_and_channel_rule_equal_the_earlier_ones(pool: PgPool) {
    let Mixed {
        env,
        people,
        teams,
        projects,
    } = mixed(pool.clone()).await;
    // 0009's function, taken from its migration so that it cannot drift from it.
    let source = include_str!("../../../database/migrations/0009_after_v0_6_0.sql");
    let from = source
        .find("CREATE OR REPLACE FUNCTION penfii.in_share_scope")
        .unwrap();
    let to = from + source[from..].find("$$;").unwrap() + 3;
    let earlier = source[from..to].replace("penfii.in_share_scope", "public.earlier_scope");
    sqlx::raw_sql(&earlier).execute(&pool).await.unwrap();

    let (checked, differ): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE penfii.in_share_scope(p.id, t.id, u.id) IS DISTINCT FROM (
             EXISTS (SELECT 1 FROM penfii.project_participants pp WHERE pp.project_id = p.id AND pp.user_id = u.id)
             AND (t.id IS NULL OR EXISTS (SELECT 1 FROM penfii.team_members tm WHERE tm.team_id = t.id AND tm.user_id = u.id))))
         FROM unnest($1::uuid[]) AS p(id)
         CROSS JOIN unnest(array_append($2::uuid[], NULL)) AS t(id)
         CROSS JOIN unnest($3::uuid[]) AS u(id)",
    )
    .bind(&projects)
    .bind(&teams)
    .bind(people.iter().map(|p| p.id).collect::<Vec<_>>())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!((checked, differ), (100, 0));

    // Every conversation there is (the Projects' own channels too), readable by the caller or not, an unknown id and one
    // id twice.
    let every: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM penfii.conversations ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    let asked: Vec<Uuid> = every
        .iter()
        .copied()
        .chain([Uuid::new_v4(), every[0]])
        .collect();
    // The open sockets of all of them ask at once (PFI-364).
    let rights = penfii_core::conversation::SharedRights::default();
    let shared = futures_util::future::join_all(
        people
            .iter()
            .map(|person| rights.ask(&pool, person.id, every.clone())),
    )
    .await;
    let mut unread_total = 0;
    for (person, shared) in people.iter().zip(shared) {
        let mut expected: BTreeMap<Uuid, i64> = BTreeMap::new();
        for sql in [EARLIER_CHANNELS, EARLIER_DMS] {
            let rows: Vec<(Uuid, i64)> = sqlx::query_as(sql)
                .bind(env.ws)
                .bind(person.id)
                .fetch_all(&pool)
                .await
                .unwrap();
            expected.extend(rows);
        }
        let shared = shared.expect("read");
        let ids = |only_counted: bool| {
            let kept = shared.iter().filter(|r| r.counted || !only_counted);
            kept.map(|r| r.conversation_id)
                .collect::<std::collections::BTreeSet<_>>()
        };
        assert_eq!(
            ids(false),
            expected.keys().copied().collect(),
            "readable by {}",
            person.email
        );
        let counted: Vec<Uuid> = sqlx::query_scalar(EARLIER_COUNTED)
            .bind(&every)
            .bind(person.id)
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(
            ids(true),
            counted.into_iter().collect(),
            "counted for {}",
            person.email
        );
        let space = env
            .call(
                person,
                "GET",
                &format!("/v1/workspaces/{}/space", env.ws),
                None,
            )
            .await;
        assert_eq!(space.status, StatusCode::OK, "{}", space.body);
        let mut listed = by_id(&space.body["channels"], "id", &["unreadCount"]);
        let dms = by_id(
            &space.body["dms"],
            "id",
            &["unreadCount", "lastMessagePreview", "lastMessageAt"],
        );
        listed.extend(dms.iter().map(|(id, v)| (*id, v[..1].to_vec())));
        let listed: BTreeMap<Uuid, i64> = listed
            .into_iter()
            .map(|(id, v)| (id, v[0].as_i64().unwrap()))
            .collect();
        assert_eq!(listed, expected, "Space of {}", person.email);
        unread_total += expected.values().sum::<i64>();

        // The small read: the same conversations (not the unknown one, each once) with the same values.
        let (status, body) = counts(&env, person, env.ws, &asked).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(
            body["items"].as_array().unwrap().len(),
            expected.len(),
            "{}",
            person.email
        );
        let small = by_id(
            &body["items"],
            "conversationId",
            &["unreadCount", "lastMessagePreview", "lastMessageAt"],
        );
        assert_eq!(
            small.keys().collect::<Vec<_>>(),
            expected.keys().collect::<Vec<_>>(),
            "{}",
            person.email
        );
        for (id, values) in &small {
            assert_eq!(
                values[0].as_i64().unwrap(),
                expected[id],
                "{} {id}",
                person.email
            );
            match dms.get(id) {
                Some(listed) => assert_eq!(values, listed, "{} {id}", person.email),
                None => assert_eq!(
                    values[1..],
                    [Value::Null, Value::Null],
                    "{} {id}",
                    person.email
                ),
            }
        }
    }
    // The seed has something to count.
    assert!(unread_total > 100, "{unread_total}");
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_small_read_says_nothing_about_what_the_caller_may_not_read(pool: PgPool) {
    let env = Env::new(pool.clone()).await;
    let outsider = env.outsider().await;
    let path = format!("/v1/workspaces/{}/channels", env.ws);
    let private = made(
        &env,
        &path,
        json!({"name": "private", "visibility": "PRIVATE"}),
    )
    .await;
    let other: Uuid = sqlx::query_scalar("SELECT id FROM penfii.workspaces WHERE name = 'Other'")
        .fetch_one(&pool)
        .await
        .unwrap();

    // Another Workspace's channel is left out, like an unknown id.
    let (status, body) = counts(&env, &outsider, other, &[private, Uuid::new_v4()]).await;
    assert_eq!((status, body), (StatusCode::OK, json!({"items": []})));
    // A Workspace the caller is not in answers as the Space listing does.
    let space = env
        .call(
            &outsider,
            "GET",
            &format!("/v1/workspaces/{}/space", env.ws),
            None,
        )
        .await;
    let (status, _) = counts(&env, &outsider, env.ws, &[private]).await;
    assert_eq!(status, space.status);
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A field the request does not have is refused.
    let route = format!("/v1/workspaces/{}/conversation-counts", env.ws);
    let body = json!({"conversationIds": [private], "all": true});
    let reply = env.call(&env.owner, "POST", &route, Some(body)).await;
    assert_eq!(reply.status, StatusCode::BAD_REQUEST, "{}", reply.body);
    // The list is bounded.
    let ids: Vec<Uuid> = (0..1001).map(|_| Uuid::new_v4()).collect();
    let (status, body) = counts(&env, &env.owner, env.ws, &ids).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, body) = counts(&env, &env.owner, env.ws, &ids[..1000]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}
