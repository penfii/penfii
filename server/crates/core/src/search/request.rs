//! What a search asks for: its filters resolved to what the person may name, and the query to OpenSearch.

use super::identifier;
use super::korean;
use super::mapping;
use super::query;
use super::{SearchError, SearchParams, decode_cursor, hash_of};
use crate::visibility::{self, ArchivedKind};
use crate::{access, project_role};
use query::{Invalid, Parsed};
use serde_json::{Value, json};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

fn kinds_for_tab(tab: &str) -> Option<Vec<&'static str>> {
    match tab {
        "" | "all" => Some(mapping::KINDS.to_vec()),
        "message" => Some(vec!["message"]),
        "ticket" => Some(vec!["ticket"]),
        "file" => Some(vec!["file"]),
        "space" => Some(vec!["space"]),
        "view" => Some(vec!["view"]),
        "doc" => Some(vec!["doc"]),
        _ => None,
    }
}

#[derive(Default, Debug)]
pub(super) struct Resolved {
    /// Channels the person named with `in:`; applies to every kind that has channels.
    channel_ids: Option<Vec<Uuid>>,
    /// Channels messages are limited to: `in:` intersected with the channels of `project:` /
    /// `team:`. Kept apart from `channel_ids` so a project filter never hides channel-less Tickets.
    message_channel_ids: Option<Vec<Uuid>>,
    from_ids: Option<Vec<Uuid>>,
    assignee_ids: Option<Vec<Uuid>>,
    assignee_none: bool,
    project_ids: Option<Vec<Uuid>>,
    team_ids: Option<Vec<Uuid>>,
    type_ids: Option<Vec<Uuid>>,
    label_ids: Option<Vec<Uuid>>,
    categories: Option<Vec<&'static str>>,
    before: Option<String>,
    after: Option<String>,
    has_file: bool,
    mentions_me: bool,
}

fn parse_uuid(value: &str) -> Option<Uuid> {
    Uuid::parse_str(value.trim()).ok()
}

async fn resolve_users(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
    key: &str,
    values: &[&str],
) -> Result<(Vec<Uuid>, bool), SearchError> {
    let mut ids = Vec::new();
    let mut none = false;
    for value in values {
        if value.eq_ignore_ascii_case("me") {
            ids.push(actor);
            continue;
        }
        if key == "assignee" && value.eq_ignore_ascii_case("none") {
            none = true;
            continue;
        }
        let rows = sqlx::query(
            "SELECT u.id, u.display_name FROM penfii.users u
             JOIN penfii.workspace_members wm ON wm.user_id=u.id AND wm.workspace_id=$1 AND wm.state='ACTIVE'
             WHERE u.id = $3 OR lower(u.username_key) = lower($2) OR lower(u.display_name) = lower($2)",
        )
        .bind(workspace_id)
        .bind(value)
        .bind(parse_uuid(value).unwrap_or(Uuid::nil()))
        .fetch_all(&mut *conn)
        .await?;
        match rows.len() {
            0 => {
                return Err(Invalid::new(
                    "unknown_filter_value",
                    format!("{key}:{value}"),
                    "no member matches this name",
                )
                .into());
            }
            1 => ids.push(rows[0].try_get("id")?),
            _ => {
                return Err(SearchError::Ambiguous {
                    token: format!("{key}:{value}"),
                    candidates: rows
                        .iter()
                        .map(|r| Ok((r.try_get("id")?, r.try_get("display_name")?)))
                        .collect::<Result<_, sqlx::Error>>()?,
                });
            }
        }
    }
    Ok((ids, none))
}

async fn resolve_projects(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    values: &[&str],
) -> Result<Vec<Uuid>, SearchError> {
    let mut ids = Vec::new();
    for value in values {
        let rows = sqlx::query(
            "SELECT id, name FROM penfii.projects
             WHERE workspace_id=$1 AND trashed_at IS NULL
               AND (id=$3 OR lower(ticket_prefix)=lower($2) OR lower(name)=lower($2))",
        )
        .bind(workspace_id)
        .bind(value)
        .bind(parse_uuid(value).unwrap_or(Uuid::nil()))
        .fetch_all(&mut *conn)
        .await?;
        match rows.len() {
            0 => {
                return Err(Invalid::new(
                    "unknown_filter_value",
                    format!("project:{value}"),
                    "no Project matches",
                )
                .into());
            }
            1 => ids.push(rows[0].try_get("id")?),
            _ => {
                return Err(SearchError::Ambiguous {
                    token: format!("project:{value}"),
                    candidates: rows
                        .iter()
                        .map(|r| Ok((r.try_get("id")?, r.try_get("name")?)))
                        .collect::<Result<_, sqlx::Error>>()?,
                });
            }
        }
    }
    Ok(ids)
}

pub(super) async fn resolve(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
    parsed: &Parsed,
    tz: &str,
) -> Result<Resolved, SearchError> {
    let mut out = Resolved::default();
    let channels = parsed.values("in");
    if !channels.is_empty() {
        let mut ids = Vec::new();
        for value in channels {
            let name = value.trim_start_matches('#');
            let rows = sqlx::query(
                "SELECT ch.id, ch.name FROM penfii.channels ch JOIN penfii.conversations c ON c.id=ch.id
                 WHERE c.workspace_id=$1 AND (ch.id=$3 OR lower(ch.name)=lower($2))",
            )
            .bind(workspace_id)
            .bind(name)
            .bind(parse_uuid(name).unwrap_or(Uuid::nil()))
            .fetch_all(&mut *conn)
            .await?;
            let candidate_ids: Vec<Uuid> = rows
                .iter()
                .map(|r| r.try_get("id"))
                .collect::<Result<_, sqlx::Error>>()?;
            let readable = visibility::channels(conn, actor, &candidate_ids).await?;
            let mut matches: Vec<&sqlx::postgres::PgRow> = Vec::new();
            for r in &rows {
                if readable.contains(&r.try_get::<Uuid, _>("id")?) {
                    matches.push(r);
                }
            }
            match matches.len() {
                0 => {
                    return Err(Invalid::new(
                        "unknown_filter_value",
                        format!("in:{value}"),
                        "no channel you can see matches",
                    )
                    .into());
                }
                1 => ids.push(matches[0].try_get("id")?),
                _ => {
                    return Err(SearchError::Ambiguous {
                        token: format!("in:{value}"),
                        candidates: matches
                            .iter()
                            .map(|r| -> Result<_, sqlx::Error> {
                                Ok((r.try_get("id")?, r.try_get("name")?))
                            })
                            .collect::<Result<Vec<_>, sqlx::Error>>()?,
                    });
                }
            }
        }
        out.channel_ids = Some(ids);
    }
    let from = parsed.values("from");
    if !from.is_empty() {
        out.from_ids = Some(
            resolve_users(conn, workspace_id, actor, "from", &from)
                .await?
                .0,
        );
    }
    let assignee = parsed.values("assignee");
    if !assignee.is_empty() {
        let (ids, none) = resolve_users(conn, workspace_id, actor, "assignee", &assignee).await?;
        out.assignee_ids = Some(ids);
        out.assignee_none = none;
    }
    let projects = parsed.values("project");
    if !projects.is_empty() {
        out.project_ids = Some(resolve_projects(conn, workspace_id, &projects).await?);
    }
    let teams = parsed.values("team");
    if !teams.is_empty() {
        let mut ids = Vec::new();
        for value in teams {
            let rows = sqlx::query(
                "SELECT id, name FROM penfii.teams WHERE workspace_id=$1 AND (id=$3 OR lower(name)=lower($2))",
            )
            .bind(workspace_id)
            .bind(value)
            .bind(parse_uuid(value).unwrap_or(Uuid::nil()))
            .fetch_all(&mut *conn)
            .await?;
            match rows.len() {
                0 => {
                    return Err(Invalid::new(
                        "unknown_filter_value",
                        format!("team:{value}"),
                        "no Team matches",
                    )
                    .into());
                }
                1 => ids.push(rows[0].try_get("id")?),
                _ => {
                    return Err(SearchError::Ambiguous {
                        token: format!("team:{value}"),
                        candidates: rows
                            .iter()
                            .map(|r| -> Result<_, sqlx::Error> {
                                Ok((r.try_get("id")?, r.try_get("name")?))
                            })
                            .collect::<Result<Vec<_>, sqlx::Error>>()?,
                    });
                }
            }
        }
        out.team_ids = Some(ids);
    }
    let types = parsed.values("type");
    if !types.is_empty() {
        let mut ids = Vec::new();
        for value in types {
            let rows: Vec<Uuid> = sqlx::query_scalar(
                "SELECT t.id FROM penfii.ticket_types t JOIN penfii.projects p ON p.id=t.project_id
                 WHERE p.workspace_id=$1 AND (t.id=$3 OR lower(t.name)=lower($2))",
            )
            .bind(workspace_id)
            .bind(value)
            .bind(parse_uuid(value).unwrap_or(Uuid::nil()))
            .fetch_all(&mut *conn)
            .await?;
            if rows.is_empty() {
                return Err(Invalid::new(
                    "unknown_filter_value",
                    format!("type:{value}"),
                    "no Ticket type matches",
                )
                .into());
            }
            ids.extend(rows);
        }
        out.type_ids = Some(ids);
    }
    let labels = parsed.values("label");
    if !labels.is_empty() {
        let mut ids = Vec::new();
        for value in labels {
            let rows: Vec<Uuid> = sqlx::query_scalar(
                "SELECT l.id FROM penfii.labels l JOIN penfii.projects p ON p.id=l.project_id
                 WHERE p.workspace_id=$1 AND (l.id=$3 OR lower(l.name)=lower($2))",
            )
            .bind(workspace_id)
            .bind(value)
            .bind(parse_uuid(value).unwrap_or(Uuid::nil()))
            .fetch_all(&mut *conn)
            .await?;
            if rows.is_empty() {
                return Err(Invalid::new(
                    "unknown_filter_value",
                    format!("label:{value}"),
                    "no label matches",
                )
                .into());
            }
            ids.extend(rows);
        }
        out.label_ids = Some(ids);
    }
    let statuses = parsed.values("status");
    if !statuses.is_empty() {
        out.categories = Some(
            statuses
                .iter()
                .filter_map(|s| query::status_category(s))
                .collect(),
        );
    }
    for (key, slot) in [("before", &mut out.before), ("after", &mut out.after)] {
        if let Some(day) = parsed.values(key).first() {
            // The day boundary is midnight in the requester's time zone.
            let at: Option<chrono::DateTime<chrono::Utc>> =
                sqlx::query_scalar("SELECT (($1::date)::timestamp AT TIME ZONE $2)")
                    .bind(day)
                    .bind(tz)
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(|_| {
                        Invalid::new("invalid_value", format!("tz={tz}"), "unknown time zone")
                    })?;
            *slot = at.map(|t| t.to_rfc3339());
        }
    }
    out.has_file = !parsed.values("has").is_empty();
    out.mentions_me = !parsed.values("mentions").is_empty();
    Ok(out)
}

fn text_fields(kind: &str) -> Vec<&'static str> {
    match kind {
        // A message is one short field beside the titles the other kinds are boosted by.
        "message" => vec!["text^4", "text.ngram^1.5", "text.en^1.5", "text.raw^3"],
        "ticket" => vec![
            "title^6",
            "title.ngram^2",
            "title.en^2",
            "title.raw^4",
            "description^2",
            "description.ngram",
            "description.en",
            "comments",
            "comments.ngram^0.5",
            "comments.en^0.5",
            "key.raw^8",
        ],
        "space" => vec![
            "name^6",
            "name.ngram^2",
            "name.en^2",
            "name.raw^4",
            "description",
            "description.en",
            "key.raw^8",
        ],
        "file" => vec![
            "filename^6",
            "filename.ngram^2",
            "filename.en^2",
            "filename.raw^6",
        ],
        "view" => vec!["name^6", "name.ngram^2", "name.en^2", "name.raw^4"],
        "doc" => vec![
            "title^6",
            "title.ngram^2",
            "title.en^2",
            "title.raw^4",
            "body^2",
            "body.ngram",
            "body.en",
            "body.raw",
            "comments",
            "comments.ngram^0.5",
            "comments.en^0.5",
        ],
        _ => vec![],
    }
}

/// What a hit whose title or name holds every word scores on top of its own: more than a message can reach, so that it
/// comes before the messages that only contain the words. Kinds are scored in indexes of their own, where field weights
/// cannot promise that. Among such hits the order is still that of their own scores. See [`title_counts`] for which kinds
/// get it.
const HELD_IN_TITLE: f64 = 10_000.0;

/// Whether a title or name that holds the query says enough about a hit of this kind to put it before the messages. Two
/// words or a phrase do for every kind. One word does for a Doc, a space or a view, which people look for by it; in the
/// title of a Ticket or the name of a file a single word is common and says little, and would bury the messages.
/// Filters are not words.
fn title_counts(kind: &str, parsed: &Parsed) -> bool {
    parsed.keywords.len() > 1
        || !parsed.phrases.is_empty()
        || matches!(kind, "doc" | "space" | "view")
}

/// The fields of the title or name of a kind. A message has none.
fn title_fields(kind: &str) -> Vec<&'static str> {
    text_fields(kind)
        .into_iter()
        .filter(|field| {
            ["title", "name", "filename"]
                .contains(&field.split(['.', '^']).next().unwrap_or_default())
        })
        .collect()
}

/// One condition for each word typed: it is in one of `fields`.
fn every_word(parsed: &Parsed, fields: &[&'static str]) -> Vec<Value> {
    parsed
        .keywords
        .iter()
        .map(|word| {
            let held = |text: &str| json!({"multi_match": {"query": text, "fields": fields, "type": "best_fields", "operator": "and"}});
            // PR-27: a Korean word typed with a particle ("기획서를") also matches by its stem; the word as typed stays.
            match korean::particle_stem(word) {
                Some(stem) => {
                    json!({"bool": {"should": [held(word), held(stem)], "minimum_should_match": 1}})
                }
                None => held(word),
            }
        })
        .collect()
}

fn phrase_fields(kind: &str) -> Vec<&'static str> {
    match kind {
        "message" => vec!["text"],
        "ticket" => vec!["title^3", "description", "comments"],
        "space" => vec!["name^3", "description"],
        "file" => vec!["filename"],
        "view" => vec!["name"],
        "doc" => vec!["title^3", "body", "comments"],
        _ => vec![],
    }
}

fn terms(field: &str, values: &[Uuid]) -> Value {
    json!({"terms": {field: values}})
}

/// The containers of one Workspace the person can read now, asked of PostgreSQL for each request. The queries of
/// messages and Tickets are narrowed by them, so their candidates are not spent on what the person may not see.
/// It only narrows: what is shown is still decided by the check of every candidate, and an index that lags behind a
/// move can at most leave a result out until it has caught up.
#[derive(Default)]
pub(super) struct Readable {
    /// The person's DMs and the channels they can read.
    conversations: Vec<Uuid>,
    /// The Projects the person has a role in.
    projects: Vec<Uuid>,
    /// The channels whose Tickets the person may open: the gate of a Ticket's origin channel, which a channel in the
    /// trash still holds.
    ticket_channels: Vec<Uuid>,
}

/// The rules are the ones the check after the search uses ([`visibility::messages`], [`visibility::tickets`] and the
/// archived places), not copies of them.
pub(super) async fn readable(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor: Uuid,
    requested: &[&'static str],
    include_archived: bool,
) -> Result<Readable, SearchError> {
    let mut out = Readable::default();
    if requested.contains(&"message") {
        out.conversations = sqlx::query_scalar(&format!(
            "SELECT c.id FROM penfii.conversations c
             JOIN penfii.workspace_members wm ON wm.workspace_id=c.workspace_id AND wm.user_id=$2 AND wm.state='ACTIVE'
             LEFT JOIN penfii.channels ch ON ch.id=c.id
             LEFT JOIN penfii.channel_members cm ON cm.channel_id=ch.id AND cm.user_id=$2
             WHERE c.workspace_id=$1 AND (
                 (c.kind='DM' AND EXISTS(SELECT 1 FROM penfii.dm_members dm
                                         WHERE dm.conversation_id=c.id AND dm.user_id=$2))
                 OR (c.kind='CHANNEL' AND COALESCE({}, false) AND ($3 OR NOT {})))",
            access::CHANNEL_READABLE,
            access::CHANNEL_CLOSED,
        ))
        .bind(workspace_id)
        .bind(actor)
        .bind(include_archived)
        .fetch_all(&mut *conn)
        .await?;
    }
    if requested.contains(&"ticket") {
        let mut projects: Vec<Uuid> =
            project_role::workspace_project_roles(conn, workspace_id, actor)
                .await?
                .into_keys()
                .collect();
        if !include_archived {
            let archived =
                visibility::in_archived_places(conn, ArchivedKind::Project, &projects).await?;
            projects.retain(|id| !archived.contains(id));
        }
        out.projects = projects;
        out.ticket_channels =
            project_role::workspace_channels_allowed(conn, workspace_id, actor).await?;
    }
    Ok(out)
}

/// What the request adds to the query of every kind: the State chip, whether archived places are asked for, and the Ticket
/// numbers (PFI-187) found in the words.
pub(super) struct Asked<'a> {
    pub(super) state_ids: &'a [Uuid],
    pub(super) include_archived: bool,
    pub(super) identified: &'a [identifier::Identified],
    pub(super) readable: &'a Readable,
}

pub(super) fn kind_query(
    kind: &str,
    workspace_id: Uuid,
    actor: Uuid,
    parsed: &Parsed,
    r: &Resolved,
    asked: &Asked<'_>,
) -> Option<Value> {
    let Asked {
        state_ids,
        include_archived,
        identified,
        readable,
    } = *asked;
    let mut filter = vec![
        json!({"term": {"workspaceId": workspace_id}}),
        json!({"term": {"kind": kind}}),
    ];
    let mut must = Vec::new();
    // `project:` / `team:` mean different fields in different kinds.
    match kind {
        "ticket" => {
            filter.push(terms("projectId", &readable.projects));
            filter.push(json!({"bool": {"should": [
                {"bool": {"must_not": {"exists": {"field": "channelId"}}}},
                terms("channelId", &readable.ticket_channels),
            ], "minimum_should_match": 1}}));
            if let Some(p) = &r.project_ids {
                filter.push(terms("projectId", p));
            }
            if let Some(c) = &r.channel_ids {
                filter.push(terms("channelId", c));
            }
            if let Some(f) = &r.from_ids {
                filter.push(terms("creatorId", f));
            }
            if let Some(a) = &r.assignee_ids {
                if r.assignee_none {
                    filter.push(json!({"bool": {"should": [terms("assigneeId", a), {"bool": {"must_not": {"exists": {"field": "assigneeId"}}}}], "minimum_should_match": 1}}));
                } else {
                    filter.push(terms("assigneeId", a));
                }
            } else if r.assignee_none {
                filter.push(json!({"bool": {"must_not": {"exists": {"field": "assigneeId"}}}}));
            }
            if let Some(t) = &r.type_ids {
                filter.push(terms("typeId", t));
            }
            if let Some(l) = &r.label_ids {
                filter.push(terms("labelIds", l));
            }
            if let Some(c) = &r.categories {
                filter.push(json!({"terms": {"statusCategory": c}}));
            }
            if !state_ids.is_empty() {
                filter.push(terms("statusId", state_ids));
            }
        }
        "message" => {
            filter.push(terms("conversationId", &readable.conversations));
            if let Some(c) = r.message_channel_ids.as_ref().or(r.channel_ids.as_ref()) {
                filter.push(terms("conversationId", c));
            }
            if let Some(f) = &r.from_ids {
                filter.push(terms("authorId", f));
            }
            if r.has_file {
                filter.push(json!({"term": {"hasFile": true}}));
            }
            if r.mentions_me {
                filter.push(json!({"term": {"mentionedUserIds": actor}}));
            }
            // A Project's messages are the messages of its channels, resolved by the caller
            // into `message_channel_ids` when `project:` is used with messages.
        }
        "space" => {
            if let Some(p) = &r.project_ids {
                filter.push(json!({"bool": {"should": [terms("projectId", p), terms("id", p)], "minimum_should_match": 1}}));
            }
            if let Some(t) = &r.team_ids {
                filter.push(json!({"bool": {"should": [terms("teamId", t), terms("id", t)], "minimum_should_match": 1}}));
            }
            if !include_archived {
                filter.push(json!({"term": {"archived": false}}));
            }
        }
        "file" => {
            if let Some(c) = &r.channel_ids {
                filter.push(terms("conversationIds", c));
            }
            if let Some(f) = &r.from_ids {
                filter.push(terms("uploaderId", f));
            }
        }
        "view" => {
            if let Some(p) = &r.project_ids {
                filter.push(terms("projectId", p));
            }
            if let Some(t) = &r.team_ids {
                filter.push(terms("teamId", t));
            }
            if let Some(f) = &r.from_ids {
                filter.push(terms("ownerId", f));
            }
        }
        "doc" => {
            if let Some(p) = &r.project_ids {
                filter.push(terms("projectId", p));
            }
            if let Some(f) = &r.from_ids {
                filter.push(terms("creatorId", f));
            }
        }
        _ => return None,
    }
    if r.before.is_some() || r.after.is_some() {
        let mut range = serde_json::Map::new();
        if let Some(b) = &r.before {
            range.insert("lt".into(), json!(b));
        }
        if let Some(a) = &r.after {
            range.insert("gte".into(), json!(a));
        }
        // Docs change in place: their date is when they last changed.
        let field = if kind == "doc" {
            "updatedAt"
        } else {
            "createdAt"
        };
        filter.push(json!({"range": {field: range}}));
    }
    let words = every_word(parsed, &text_fields(kind));
    let mut index = 0;
    while index < parsed.keywords.len() {
        // PFI-187: a Ticket number the person may see (`FDS 045`, `fds045`, `FDS-45`) is one thing for Tickets: the Ticket
        // itself, by its Key or a Key it had before, or whatever names that Key in its text. Its words are not looked for
        // one by one. Every other word and filter still has to hold, and the Ticket's own match ranks first.
        if kind == "ticket"
            && let Some(number) = identified.iter().find(|n| n.first == index)
        {
            let key = number.key.to_lowercase();
            let named = json!({"multi_match": {"query": key, "fields": text_fields(kind), "type": "best_fields", "operator": "and"}});
            must.push(json!({"bool": {"should": [
                named,
                {"term": {"id": {"value": number.ticket_id, "boost": 60}}},
                {"term": {"key": {"value": key, "boost": 50}}},
                {"term": {"previousKeys": {"value": key, "boost": 40}}},
            ], "minimum_should_match": 1}}));
            index += number.words;
            continue;
        }
        must.push(words[index].clone());
        index += 1;
    }
    for phrase in &parsed.phrases {
        must.push(json!({"multi_match": {"query": phrase, "fields": phrase_fields(kind), "type": "phrase"}}));
    }
    let mut query = json!({"bool": {"filter": filter, "must": must}});
    let titles = title_fields(kind);
    if !titles.is_empty() && !(parsed.keywords.is_empty() && parsed.phrases.is_empty()) {
        let mut holds = Vec::new();
        if title_counts(kind, parsed) {
            let mut in_title = every_word(parsed, &titles);
            in_title.extend(parsed.phrases.iter().map(
                |phrase| json!({"multi_match": {"query": phrase, "fields": titles, "type": "phrase"}}),
            ));
            holds.push(json!({"bool": {"must": in_title}}));
        }
        // The Ticket a number in the query means stays first: it is among the hits that get the bonus, however many words.
        if kind == "ticket" {
            holds.extend(
                identified
                    .iter()
                    .map(|number| json!({"term": {"id": number.ticket_id}})),
            );
        }
        if !holds.is_empty() {
            query["bool"]["should"] = json!([{"constant_score": {
                "filter": {"bool": {"should": holds, "minimum_should_match": 1}},
                "boost": HELD_IN_TITLE,
            }}]);
        }
    }
    Some(query)
}

/// What a search request asks for, once it has been validated. No database access and no
/// permission decision: the caller still checks membership and every result is still re-checked
/// for visibility after the index answers.
pub(super) struct SearchPlan {
    pub(super) parsed: Parsed,
    /// The result kinds to search: the tab's kinds that support every filter given.
    pub(super) requested: Vec<&'static str>,
    pub(super) limit: usize,
    /// The query as it is echoed back, and hashed into the paging cursor.
    pub(super) normalized: Value,
    pub(super) hash: String,
    /// The `search_after` position decoded from the cursor.
    pub(super) after: Option<Value>,
}

pub(super) fn plan_search(params: &SearchParams) -> Result<SearchPlan, SearchError> {
    let parsed = query::parse(&params.q)?;
    let tab_kinds = kinds_for_tab(&params.kind).ok_or_else(|| {
        Invalid::new(
            "invalid_value",
            format!("kind={}", params.kind),
            "unknown result type",
        )
    })?;
    let limit = params.limit.unwrap_or(20);
    if !(1..=50).contains(&limit) {
        return Err(Invalid::new("invalid_value", "limit", "limit is 1 to 50").into());
    }
    let limit = limit as usize;
    // A kind that lacks a filtered field is left out.
    let requested: Vec<&'static str> = tab_kinds
        .into_iter()
        .filter(|kind| {
            parsed
                .filters
                .iter()
                .all(|(key, _)| query::kind_supports(kind, key))
                && (params.state_ids.is_empty() || *kind == "ticket")
        })
        .collect();
    let normalized = {
        let mut n = parsed.normalized();
        n["stateIds"] = json!(params.state_ids);
        n["kind"] = json!(if params.kind.is_empty() {
            "all"
        } else {
            &params.kind
        });
        n
    };
    let hash = hash_of(&normalized);
    let after = match &params.cursor {
        Some(cursor) => Some(decode_cursor(cursor, &hash)?),
        None => None,
    };

    Ok(SearchPlan {
        parsed,
        requested,
        limit,
        normalized,
        hash,
        after,
    })
}

/// `project:` and `team:` narrow what is searched: messages through the channels of those Projects,
/// Tickets and Spaces through the Projects of those Teams. This only narrows the query; what the
/// actor may see is decided by the query's own filters and the visibility re-check after it.
pub(super) async fn narrow_by_project_and_team(
    conn: &mut PgConnection,
    requested: &[&'static str],
    resolved: &mut Resolved,
) -> Result<(), SearchError> {
    // `project:` and `team:` narrow messages through the channels of those Projects.
    if requested.contains(&"message")
        && (resolved.project_ids.is_some() || resolved.team_ids.is_some())
    {
        let channels: Vec<Uuid> = sqlx::query_scalar(
            "SELECT ch.id FROM penfii.channels ch
             WHERE ($1::uuid[] IS NOT NULL AND ch.project_id = ANY($1))
                OR ($2::uuid[] IS NOT NULL AND (ch.team_id = ANY($2)
                    OR ch.project_id IN (SELECT project_id FROM penfii.project_teams WHERE team_id = ANY($2))))",
        )
        .bind(resolved.project_ids.as_deref())
        .bind(resolved.team_ids.as_deref())
        .fetch_all(&mut *conn)
        .await?;
        resolved.message_channel_ids = Some(match resolved.channel_ids.clone() {
            Some(existing) => existing
                .into_iter()
                .filter(|c| channels.contains(c))
                .collect(),
            None => channels,
        });
    }
    // `team:` for Tickets, Spaces and Views means the Projects of that Team.
    if let Some(teams) = resolved.team_ids.clone() {
        let projects: Vec<Uuid> = sqlx::query_scalar(
            "SELECT project_id FROM penfii.project_teams WHERE team_id = ANY($1)",
        )
        .bind(&teams)
        .fetch_all(&mut *conn)
        .await?;
        if requested.contains(&"ticket") || requested.contains(&"doc") {
            resolved.project_ids = Some(match resolved.project_ids.take() {
                Some(existing) => existing
                    .into_iter()
                    .filter(|p| projects.contains(p))
                    .collect(),
                None => projects,
            });
        }
    }
    Ok(())
}
