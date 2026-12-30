//! PFI-331: a small fixed set of objects and queries that the ranking is held to. Every query of a kind a person would
//! type finds what it means among the first ten results, a Ticket number finds its Ticket first, and nothing the person
//! may not read is ever among them.

use super::access::grant_project;
use super::docs::{make_doc_with, para};
use super::inbox::member;
use super::search::{index_now, search_world};
use super::{World, call, channel, make_ticket, new_project, send, workspace};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Names of this test's objects to their ids.
type Names = HashMap<&'static str, String>;

async fn ticket(world: &World, project: &str, title: &str, description: &str) -> Value {
    let (status, body) = make_ticket(
        world,
        project,
        &Uuid::new_v4().to_string(),
        json!({"title": title, "descriptionMd": description}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body
}

async fn say(world: &World, conversation: Uuid, text: &str) -> String {
    let (status, body) = send(world, &world.owner_cookie, conversation, text, None, None).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    body["id"].as_str().unwrap().to_owned()
}

fn encode(query: &str) -> String {
    query
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn the_relevance_set(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("rel-{}", Uuid::new_v4())).await;
    let (member_id, cookie) = member(world, ws, "rel-member").await;
    let email: String = sqlx::query_scalar("SELECT email FROM penfii.users WHERE id=$1")
        .bind(member_id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
    let (project, _) = new_project(world, ws, "Release").await;
    let (before, _) = new_project(world, ws, "Elder").await;
    let (vault, _) = new_project(world, ws, "Vault").await;
    grant_project(world, &project, &email, "VIEWER").await;
    grant_project(world, &before, &email, "VIEWER").await;
    let room = channel(world, ws, "release-room", "PUBLIC").await;
    let review = channel(world, ws, "design-review", "PUBLIC").await;
    let secret = channel(world, ws, "vault-room", "PRIVATE").await;

    let mut names = Names::new();
    let mut keys: HashMap<&str, String> = HashMap::new();
    for (name, title, description) in [
        ("t_schedule", "배포 일정을 확정한다", "담당자를 정한다"),
        ("t_search", "검색 기능 개선", "느린 질의를 고친다"),
        (
            "t_staging",
            "Deploying the staging environment",
            "scripts and checks",
        ),
        (
            "t_notes",
            "Release notes for the mobile app",
            "what changed this month",
        ),
        ("t_payment", "결제 모듈 오류 수정", "카드 결제가 실패한다"),
        ("t_oauth", "OAuth token refresh race", "two clients at once"),
        ("t_a11y", "로그인 화면 접근성 점검", "키보드만으로 확인"),
        ("t_backup", "Backup and restore drill", "quarterly"),
        ("t_limit", "API rate limit 조정", "요청 제한을 다시 정한다"),
        (
            "t_queue",
            "Migrate notifications to the new queue",
            "no downtime",
        ),
        ("t_dark", "다크 모드 색상 대비", "대비 4.5 이상"),
        (
            "t_mail",
            "Improve onboarding emails",
            "shorter subject lines",
        ),
        ("t_session", "세션 만료 시간 설정", "관리자 화면"),
        ("t_quoted", "분기 결산 보고 자동화", "수작업을 줄인다"),
    ] {
        let made = ticket(world, &project, title, description).await;
        names.insert(name, made["id"].as_str().unwrap().to_owned());
        keys.insert(name, made["key"].as_str().unwrap().to_owned());
    }
    // Many Tickets that say "배포" in their title: the messages that say it must not sink below them all.
    for n in 1..=12 {
        ticket(world, &project, &format!("배포 점검 항목 {n}"), "점검").await;
    }
    let moved = ticket(world, &before, "Quarterly capacity plan", "numbers").await;
    let (status, after, _) = call(
        &world.app,
        "POST",
        &format!(
            "/v1/tickets/{}/commands/move-to-project",
            moved["id"].as_str().unwrap()
        ),
        Some(&world.owner_cookie),
        Some("rel-move"),
        Some(json!({"targetProjectId": project, "expectedRevision": moved["revisionNo"]})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{after}");
    names.insert("t_moved", moved["id"].as_str().unwrap().to_owned());
    keys.insert("previous", moved["key"].as_str().unwrap().to_owned());

    for (name, conversation, text) in [
        ("m_thursday", room, "배포는 목요일 오후에 합니다"),
        ("m_slow", room, "검색기능이 느려요"),
        ("m_hotfix", room, "We deployed the hotfix yesterday"),
        (
            "m_draft",
            review,
            "The release notes draft is ready for review",
        ),
        ("m_payment", room, "결제에서 오류가 납니다"),
        ("m_tokens", review, "refresh tokens are rotating now"),
        ("m_minutes", room, "회의록은 문서에 올렸습니다"),
        ("m_restore", room, "restore took twelve minutes"),
        ("m_dashboards", review, "dashboards look broken on mobile"),
        ("m_calendar", room, "캘린더 연동 요청이 들어왔어요"),
        ("m_review", review, "PR review 부탁드립니다"),
        ("m_lunch", room, "lunch at noon?"),
    ] {
        names.insert(name, say(world, conversation, text).await);
    }
    // Messages that are nothing but a Ticket's title, with and without its Key.
    for (name, text) in [
        ("m_quote", "분기 결산 보고 자동화".to_owned()),
        (
            "m_quote_key",
            format!("{} 분기 결산 보고 자동화", keys["t_quoted"]),
        ),
    ] {
        names.insert(name, say(world, room, &text).await);
    }
    for (name, title, body) in [
        ("d_deploy", "배포 절차", "배포 전에 백업을 받는다"),
        ("d_search", "Search design", "ranking and permissions"),
        ("d_welcome", "온보딩 가이드", "첫 주에 할 일"),
        (
            "d_incident",
            "Incident runbook",
            "restore the database from backup",
        ),
    ] {
        let id = make_doc_with(
            world,
            &world.owner_cookie,
            ws,
            title,
            json!([para(body)]),
            json!({}),
        )
        .await;
        names.insert(name, id);
    }

    // What the member may not read, saying the same words.
    let mut hidden = HashSet::new();
    for title in [
        "배포 비밀 키 교체",
        "Release notes embargo",
        "결제 오류 감사",
    ] {
        let made = ticket(world, &vault, title, "vault").await;
        hidden.insert(made["id"].as_str().unwrap().to_owned());
    }
    for text in [
        "배포 비밀번호는 금고에",
        "release notes are embargoed until Friday",
        "결제 오류 원인은 내부 계정",
    ] {
        hidden.insert(say(world, secret, text).await);
    }
    index_now(&sw, ws).await;

    let key = |name: &str| keys[name].clone();
    let spaced = key("t_search").replace('-', " ");
    let joined = key("t_backup").replace('-', "").to_lowercase();
    // (group, query, kind, what a person means)
    let cases: Vec<(&str, String, &str, Vec<&str>)> = vec![
        (
            "identifier",
            key("t_schedule"),
            "ticket",
            vec!["t_schedule"],
        ),
        (
            "identifier",
            key("t_payment").to_lowercase(),
            "ticket",
            vec!["t_payment"],
        ),
        ("identifier", spaced, "ticket", vec!["t_search"]),
        ("identifier", joined, "all", vec!["t_backup"]),
        ("identifier", key("previous"), "ticket", vec!["t_moved"]),
        ("identifier", key("t_quoted"), "all", vec!["t_quoted"]),
        (
            "quoted",
            "분기 결산 보고 자동화".into(),
            "all",
            vec!["t_quoted"],
        ),
        ("korean", "배포 일정".into(), "all", vec!["t_schedule"]),
        ("korean", "배포".into(), "all", vec!["m_thursday"]),
        ("korean", "배포 절차".into(), "all", vec!["d_deploy"]),
        (
            "korean",
            "검색 기능".into(),
            "all",
            vec!["t_search", "m_slow"],
        ),
        (
            "korean",
            "검색기능".into(),
            "all",
            vec!["t_search", "m_slow"],
        ),
        (
            "korean",
            "결제 오류".into(),
            "all",
            vec!["t_payment", "m_payment"],
        ),
        ("korean", "회의록을".into(), "message", vec!["m_minutes"]),
        ("korean", "온보딩".into(), "doc", vec!["d_welcome"]),
        ("mixed", "API 조정".into(), "all", vec!["t_limit"]),
        ("mixed", "PR review".into(), "all", vec!["m_review"]),
        ("mixed", "rate limit".into(), "ticket", vec!["t_limit"]),
        ("mixed", "다크 모드".into(), "all", vec!["t_dark"]),
        (
            "english",
            "deploying".into(),
            "all",
            vec!["t_staging", "m_hotfix"],
        ),
        (
            "english",
            "release note".into(),
            "all",
            vec!["t_notes", "m_draft"],
        ),
        (
            "english",
            "token".into(),
            "all",
            vec!["t_oauth", "m_tokens"],
        ),
        (
            "english",
            "dashboard".into(),
            "message",
            vec!["m_dashboards"],
        ),
        ("english", "notification".into(), "ticket", vec!["t_queue"]),
        ("english", "email".into(), "ticket", vec!["t_mail"]),
        (
            "phrase",
            "\"release notes\"".into(),
            "all",
            vec!["t_notes", "m_draft"],
        ),
        (
            "filter",
            "배포 in:#release-room".into(),
            "message",
            vec!["m_thursday"],
        ),
        (
            "filter",
            "세션 status:not-started".into(),
            "ticket",
            vec!["t_session"],
        ),
        (
            "filter",
            "검색 project:Release".into(),
            "ticket",
            vec!["t_search"],
        ),
        ("rights", "비밀".into(), "all", vec![]),
        ("rights", "embargo".into(), "all", vec![]),
        ("typo", "relaese notse".into(), "all", vec![]),
        ("typo", "배퐁".into(), "all", vec![]),
    ];

    let mut missed = Vec::new();
    for (group, query, kind, expected) in &cases {
        let (status, body, _) = call(
            &sw.app,
            "GET",
            &format!(
                "/v1/workspaces/{ws}/search?q={}&kind={kind}&limit=10",
                encode(query)
            ),
            Some(&cookie),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{query}: {body}");
        let found: Vec<&str> = body["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap())
            .collect();
        for id in &found {
            assert!(!hidden.contains(*id), "{query}: leaked {id} in {body}");
        }
        for name in expected {
            let rank = found.iter().position(|id| *id == names[name]);
            // A Ticket number means one Ticket: it comes first.
            // A title that messages quote word for word still has its Ticket among the first three.
            let too_low = match *group {
                "identifier" => rank != Some(0),
                "quoted" => rank.is_some_and(|rank| rank > 2),
                _ => false,
            };
            if rank.is_none() || too_low {
                missed.push(format!("{group} {query:?} ({kind}): {name} at {rank:?}"));
            }
        }
    }
    assert!(missed.is_empty(), "{}", missed.join("\n"));
}

/// With two words or more, a Doc, Ticket, file or space whose title or name holds every one comes before the messages that only contain them,
/// however many there are and however short: the two are scored in different indexes, so no field weight keeps that
/// order. An object that only mentions the words in its text gets no such place, so the messages are not buried. With one
/// word only Docs, spaces and views get it: the `배포` case of the set above holds the Ticket side of that.
#[sqlx::test(migrator = "crate::common::GUARD")]
async fn a_title_that_holds_the_words_comes_before_the_messages(pool: PgPool) {
    let world = &World::new(pool).await;
    let Some(sw) = search_world(world).await else {
        return;
    };
    let ws = workspace(world, &format!("rel-title-{}", Uuid::new_v4())).await;
    let (project, _) = new_project(world, ws, "Shop").await;
    let room = channel(world, ws, "shop-room", "PUBLIC").await;

    // A message index of some size: 1,000 short messages for each query, among 4,000 about something else.
    for (first, count, text) in [
        (100, 1000, "결제 오류 또 났어요"),
        (2000, 1000, "payment error again"),
        (4000, 1000, "환불 해 주세요"),
        (6000, 4000, "점심 먹고 봅시다 see you after lunch"),
    ] {
        sqlx::query(
            "INSERT INTO penfii.messages(id,conversation_id,stream_seq,author_id,body_md)
             SELECT gen_random_uuid(),$1,$2+g,$3,$4 FROM generate_series(1,$5) g",
        )
        .bind(room)
        .bind(first)
        .bind(world.owner_id)
        .bind(text)
        .bind(count)
        .execute(&world.pool)
        .await
        .unwrap();
    }

    // For each query: what holds it in a title or name, and a Ticket that only says it in its description.
    let mut expected = Vec::new();
    for (query, ticket_title, doc_title, channel_name, filename) in [
        (
            "결제 오류",
            "결제 오류 재현",
            "결제 오류 정리",
            "결제-오류",
            "결제_오류_기록.txt",
        ),
        (
            "payment error",
            "Payment error on checkout",
            "Payment error handbook",
            "payment-error",
            "payment_error.log",
        ),
    ] {
        let titled = ticket(world, &project, ticket_title, "steps").await;
        let mentions = ticket(world, &project, "화면 점검 checkout screen", query).await;
        let doc = make_doc_with(
            world,
            &world.owner_cookie,
            ws,
            doc_title,
            json!([para("notes")]),
            json!({}),
        )
        .await;
        let space = channel(world, ws, channel_name, "PUBLIC").await;
        let file = Uuid::new_v4();
        sqlx::query("INSERT INTO penfii.files(id,workspace_id,storage_key,filename,byte_size,detected_mime,state,created_by) VALUES($1,$2,$3,$4,7,'text/plain','AVAILABLE',$5)")
            .bind(file).bind(ws).bind(format!("rel/{file}")).bind(filename).bind(world.owner_id)
            .execute(&world.pool).await.unwrap();
        sqlx::query(
            "INSERT INTO penfii.message_attachments(id,message_id,file_id)
             SELECT $1, id, $2 FROM penfii.messages WHERE conversation_id=$3 ORDER BY stream_seq DESC LIMIT 1",
        )
        .bind(Uuid::new_v4())
        .bind(file)
        .bind(room)
        .execute(&world.pool)
        .await
        .unwrap();
        let titles = [
            titled["id"].as_str().unwrap().to_owned(),
            doc,
            space.to_string(),
            file.to_string(),
        ];
        expected.push((query, titles, mentions["id"].as_str().unwrap().to_owned()));
    }
    let one_word = make_doc_with(
        world,
        &world.owner_cookie,
        ws,
        "환불 정책",
        json!([para("notes")]),
        json!({}),
    )
    .await;
    for kind in ["message", "file"] {
        sw.engine.indexer.request_reindex(kind).await.unwrap();
        sw.engine.indexer.backfill(kind).await.unwrap();
    }
    index_now(&sw, ws).await;

    let mut wrong = Vec::new();
    for (query, titles, mentions) in &expected {
        let (status, body, _) = call(
            &sw.app,
            "GET",
            &format!(
                "/v1/workspaces/{ws}/search?q={}&kind=all&limit=20",
                encode(query)
            ),
            Some(&world.owner_cookie),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{query}: {body}");
        let results = body["results"].as_array().unwrap();
        let first_message = results
            .iter()
            .position(|r| r["kind"] == "message")
            .unwrap_or(results.len());
        let rank = |id: &str| results.iter().position(|r| r["id"] == id);
        for (what, id) in ["ticket", "doc", "space", "file"].iter().zip(titles) {
            if rank(id).is_none_or(|at| at > first_message) {
                wrong.push(format!(
                    "{query:?}: {what} at {:?}, first message at {first_message}",
                    rank(id)
                ));
            }
        }
        if first_message == results.len() || rank(mentions).is_some_and(|at| at < first_message) {
            wrong.push(format!(
                "{query:?}: the messages are buried under a mention: {:?} before {first_message}",
                rank(mentions)
            ));
        }
    }
    // One word: as typed, with a particle, and with a filter, which is no second word.
    for query in ["환불", "환불을", "환불 from:me"] {
        let (status, body, _) = call(
            &sw.app,
            "GET",
            &format!(
                "/v1/workspaces/{ws}/search?q={}&kind=all&limit=20",
                encode(query)
            ),
            Some(&world.owner_cookie),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{query}: {body}");
        if body["results"][0]["id"] != one_word {
            wrong.push(format!("{query:?}: the Doc is not first: {body}"));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}
