//! Index settings and mappings. Changing anything here means bumping `MAPPING_VERSION`, except [`REFRESH_INTERVAL`], which
//! an existing index takes while it works.

use serde_json::{Value, json};

pub const MAPPING_VERSION: i32 = 3;

/// The version an index of `kind` is built to: the mapping's, plus how often that kind alone changed
/// which objects it holds. Raising a kind's step rebuilds that kind once on start-up and no other.
/// Steps only ever go up.
pub fn version_of(kind: &str) -> i32 {
    let step = match kind {
        // 1: files in a Doc page's body and on Doc comments.
        "file" => 1,
        _ => 0,
    };
    MAPPING_VERSION + step
}

pub const KINDS: &[&str] = &["message", "ticket", "space", "file", "view", "doc"];

fn text() -> Value {
    json!({
        "type": "text",
        "analyzer": "ko_text",
        "fields": {
            "ngram": {"type": "text", "analyzer": "ko_ngram", "search_analyzer": "ko_ngram"},
            "raw": {"type": "text", "analyzer": "raw_token"},
            // Version 2: English word forms (plural, -ed, -ing) meet by their stem.
            "en": {"type": "text", "analyzer": "en_text"}
        }
    })
}

fn kw() -> Value {
    json!({"type": "keyword"})
}

fn date() -> Value {
    json!({"type": "date"})
}

/// How soon a change can be found. It is OpenSearch's own default, but written down: an index without it is not
/// refreshed any more once nobody has searched for 30 seconds, and the next search then waits up to a second (PFI-366).
/// An index gets it when it takes over; until then nobody searches it, and it is filled without (`-1`).
pub const REFRESH_INTERVAL: &str = "1s";

pub fn settings() -> Value {
    json!({
        "number_of_shards": 1,
        "number_of_replicas": 0,
        "refresh_interval": "-1",
        "max_ngram_diff": 1,
        "analysis": {
            "tokenizer": {
                "ko_nori": {"type": "nori_tokenizer", "decompound_mode": "mixed"},
                "ngram_2_3": {"type": "ngram", "min_gram": 2, "max_gram": 3, "token_chars": ["letter", "digit"]}
            },
            "filter": {
                "ko_pos": {"type": "nori_part_of_speech"},
                "en_possessive": {"type": "stemmer", "language": "possessive_english"},
                "en_light": {"type": "stemmer", "language": "light_english"}
            },
            "normalizer": {"lc": {"type": "custom", "filter": ["lowercase"]}},
            "analyzer": {
                "ko_text": {"type": "custom", "tokenizer": "ko_nori", "filter": ["lowercase", "ko_pos"]},
                "ko_ngram": {"type": "custom", "tokenizer": "ngram_2_3", "filter": ["lowercase"]},
                "raw_token": {"type": "custom", "tokenizer": "whitespace", "filter": ["lowercase"]},
                "en_text": {"type": "custom", "tokenizer": "standard", "filter": ["lowercase", "en_possessive", "en_light"]}
            }
        }
    })
}

fn envelope(properties: Value) -> Value {
    let mut all = json!({
        "workspaceId": kw(),
        "kind": kw(),
        "id": kw(),
        "createdAt": date(),
        "updatedAt": date(),
        "sourceVersion": {"type": "long"},
    });
    if let (Value::Object(base), Value::Object(extra)) = (&mut all, properties) {
        base.extend(extra);
    }
    json!({"dynamic": "strict", "properties": all})
}

pub fn mappings(kind: &str) -> Value {
    match kind {
        "message" => envelope(json!({
            "text": text(),
            "conversationId": kw(), "channelId": kw(), "threadRootId": kw(), "authorId": kw(),
            "mentionedUserIds": kw(), "hasFile": {"type": "boolean"},
        })),
        "ticket" => envelope(json!({
            "key": {"type": "keyword", "normalizer": "lc", "fields": {"raw": {"type": "text", "analyzer": "raw_token"}}},
            "previousKeys": {"type": "keyword", "normalizer": "lc"},
            "title": text(), "description": text(), "comments": text(),
            "projectId": kw(), "channelId": kw(), "typeId": kw(), "statusId": kw(), "statusCategory": kw(),
            "priority": kw(), "assigneeId": kw(), "creatorId": kw(), "labelIds": kw(), "parentId": kw(),
            "dueOn": date(),
        })),
        "space" => envelope(json!({
            "spaceKind": kw(), "name": text(), "description": text(),
            "key": {"type": "keyword", "normalizer": "lc", "fields": {"raw": {"type": "text", "analyzer": "raw_token"}}},
            "archived": {"type": "boolean"}, "projectId": kw(), "teamId": kw(),
        })),
        "file" => envelope(json!({
            "filename": text(), "mime": kw(), "uploaderId": kw(),
            "conversationIds": kw(), "messageIds": kw(), "byteSize": {"type": "long"},
        })),
        "view" => envelope(json!({
            "name": text(), "scopeKind": kw(), "projectId": kw(), "teamId": kw(), "ownerId": kw(),
            "shared": {"type": "boolean"},
        })),
        // No visibility, participants, roles or relation targets: access is decided only in
        // PostgreSQL when a candidate is shown.
        "doc" => envelope(json!({
            "title": text(), "body": text(), "comments": text(),
            "projectId": kw(), "parentId": kw(), "creatorId": kw(),
        })),
        _ => json!({"dynamic": "strict", "properties": {}}),
    }
}

pub fn index_body(kind: &str) -> Value {
    json!({
        "settings": settings(),
        "mappings": mappings(kind),
    })
}
