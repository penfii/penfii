//! The data step of the Markdown release (PFI-097, `CONTRACT.md` section 7): every body that is still stored as
//! JSON gets its Markdown text, in batches, without touching the source and without any event.
//!
//! `admin-cli migrate` calls [`run`] after the SQL migrations. The step is safe to repeat: a row is picked
//! while its `*_md` column is NULL, so a crash resumes where it stopped and a second run changes nothing. A row
//! that cannot be converted is skipped and reported; the caller stops the release when [`Report::failures`] is
//! not empty, and `core-api` refuses to start while [`unconverted`] finds a row (section 7.3).
//!
//! The conversion itself is the pure converter of `legacy_markdown` (PFI-100); this module only drives it
//! through the [`LegacyConverter`] trait, so its tests do not depend on that file.
//!
//! The last step of the release (PFI-103, M17) is [`drop_legacy_columns`]: when, and only when, every row has its
//! Markdown, the old JSON columns are dropped and the `*_md` columns become NOT NULL. A repeated run finds the columns
//! gone and converts nothing.

use std::collections::BTreeMap;

pub use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};

use crate::automation::text::stamp_text_format;

/// The line-break context of the area a body belongs to (`CONTRACT.md` 2.1 and amendment A1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Context {
    /// Docs, versions, templates: a newline inside a text node becomes a hard break.
    Document,
    /// Ticket descriptions, comments, messages: a newline stays a bare newline.
    Conversation,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Converted {
    pub markdown: String,
    /// What the old shape could say and Markdown cannot: `(kind, count)`.
    pub losses: Vec<(String, u32)>,
}

pub trait LegacyConverter {
    /// A `penfii.doc` v1 block document (pages, versions, templates, ticket descriptions).
    fn doc(&self, content: &Value, context: Context) -> Result<Converted, String>;
    /// A rich text v1 document (messages, comments).
    fn richtext(&self, body: &Value, context: Context) -> Result<Converted, String>;
}

/// The converter of PFI-100 (`legacy_markdown`) behind the trait.
pub struct Legacy;

impl Legacy {
    fn context(context: Context) -> crate::legacy_markdown::MarkdownContext {
        match context {
            Context::Document => crate::legacy_markdown::MarkdownContext::Document,
            Context::Conversation => crate::legacy_markdown::MarkdownContext::Conversation,
        }
    }

    fn converted(converted: crate::legacy_markdown::Converted) -> Converted {
        Converted {
            markdown: converted.markdown,
            losses: converted
                .losses
                .into_iter()
                .map(|loss| (loss.kind.to_string(), loss.count))
                .collect(),
        }
    }
}

impl LegacyConverter for Legacy {
    fn doc(&self, content: &Value, context: Context) -> Result<Converted, String> {
        if context == Context::Conversation {
            if content.is_null() || content.as_object().is_some_and(serde_json::Map::is_empty) {
                return Ok(Converted::default());
            }
            if let Some(text) = content.as_str() {
                return Ok(Converted {
                    markdown: crate::legacy_markdown::escape_plain(text),
                    losses: Vec::new(),
                });
            }
            if content.get("type").and_then(Value::as_str) == Some("doc") {
                return self.richtext(content, context);
            }
        }
        crate::legacy_markdown::doc_v1_to_markdown(content, Self::context(context))
            .map(Self::converted)
            .map_err(|error| error.to_string())
    }
    fn richtext(&self, body: &Value, context: Context) -> Result<Converted, String> {
        // v0.5.4 blanked the body of a deleted Ticket comment to `{}`, and its comment API took any JSON object, so a
        // block document (`penfii.doc`) was stored as a comment too. Both are ordinary data, not damage.
        if body.as_object().is_some_and(serde_json::Map::is_empty) {
            return Ok(Converted::default());
        }
        if body.get("type").is_none() && body.get("blocks").is_some_and(Value::is_array) {
            return self.doc(body, context);
        }
        crate::legacy_markdown::richtext_v1_to_markdown(body, Self::context(context))
            .map(Self::converted)
            .map_err(|error| error.to_string())
    }
}

#[derive(Clone, Copy)]
enum Shape {
    Doc,
    RichText,
    TicketSnapshot,
    Draft,
    DraftConflict,
}

struct Spec {
    table: &'static str,
    /// SQL expression naming a row in a report.
    key: &'static str,
    json: &'static str,
    md: Option<&'static str>,
    shape: Shape,
    context: Context,
    /// `content_hash` is recomputed over the text.
    hash: Option<&'static str>,
    /// Set to 2 (Markdown) with the text.
    schema: Option<&'static str>,
}

impl Spec {
    fn pending(&self) -> String {
        match self.md {
            Some(column) => format!("{column} IS NULL"),
            None => format!(
                "{} <> 2",
                self.schema
                    .expect("in-place body requires a schema version")
            ),
        }
    }
}

const SPECS: &[Spec] = &[
    Spec {
        table: "doc_pages",
        key: "id::text",
        json: "content",
        md: Some("content_md"),
        shape: Shape::Doc,
        context: Context::Document,
        hash: Some("content_hash"),
        schema: Some("content_schema_version"),
    },
    Spec {
        table: "doc_versions",
        key: "page_id::text || '#' || version_no::text",
        json: "content",
        md: Some("content_md"),
        shape: Shape::Doc,
        context: Context::Document,
        hash: Some("content_hash"),
        schema: Some("content_schema_version"),
    },
    Spec {
        table: "doc_templates",
        key: "id::text",
        json: "content",
        md: Some("content_md"),
        shape: Shape::Doc,
        context: Context::Document,
        hash: None,
        schema: Some("content_schema_version"),
    },
    Spec {
        table: "doc_comments",
        key: "id::text",
        json: "body",
        md: Some("body_md"),
        shape: Shape::RichText,
        context: Context::Conversation,
        hash: None,
        schema: None,
    },
    Spec {
        table: "tickets",
        key: "id::text",
        json: "description",
        md: Some("description_md"),
        shape: Shape::Doc,
        context: Context::Conversation,
        hash: None,
        schema: Some("description_schema_version"),
    },
    Spec {
        table: "ticket_comments",
        key: "id::text",
        json: "body",
        md: Some("body_md"),
        shape: Shape::RichText,
        context: Context::Conversation,
        hash: None,
        schema: Some("body_schema_version"),
    },
    Spec {
        table: "ticket_revisions",
        key: "ticket_id::text || '#' || revision_no::text",
        json: "snapshot",
        md: None,
        shape: Shape::TicketSnapshot,
        context: Context::Conversation,
        hash: None,
        schema: Some("snapshot_schema_version"),
    },
    Spec {
        table: "messages",
        key: "id::text",
        json: "body",
        md: Some("body_md"),
        shape: Shape::RichText,
        context: Context::Conversation,
        hash: None,
        schema: Some("body_schema_version"),
    },
    Spec {
        table: "message_versions",
        key: "message_id::text || '#' || version::text",
        json: "body",
        md: Some("body_md"),
        shape: Shape::RichText,
        context: Context::Conversation,
        hash: None,
        schema: Some("body_schema_version"),
    },
    Spec {
        table: "drafts",
        key: "id::text",
        json: "payload",
        md: None,
        shape: Shape::Draft,
        context: Context::Conversation,
        hash: None,
        schema: Some("payload_schema_version"),
    },
    Spec {
        table: "draft_conflicts",
        key: "id::text",
        json: "payload",
        md: None,
        shape: Shape::DraftConflict,
        context: Context::Conversation,
        hash: None,
        schema: Some("payload_schema_version"),
    },
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub table: &'static str,
    /// Row id, `page_id#version_no` or `message_id#version`.
    pub key: String,
    pub reason: String,
}

#[derive(Debug, Default)]
pub struct Report {
    pub converted: BTreeMap<&'static str, u64>,
    pub failures: Vec<Failure>,
    pub losses: BTreeMap<String, u64>,
    /// Pages whose Yjs copy (v0.5.4) is ahead of the page text: edits that were never saved to the page. Nothing is
    /// converted while there are any (CONTRACT 7.2 step 0).
    pub unmaterialised_pages: Vec<String>,
}

impl Report {
    pub fn is_clean(&self) -> bool {
        self.failures.is_empty() && self.unmaterialised_pages.is_empty()
    }
}

pub fn sha256_hex(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// Pages with Yjs edits that the page text does not contain yet (none when the tables are gone). The co-editing stack is
/// removed with this release, so such an edit would be lost: the step reports it and converts nothing.
pub async fn unmaterialised_pages(pool: &PgPool) -> Result<Vec<String>, sqlx::Error> {
    let mut conn = pool.acquire().await?;
    unmaterialised_in(&mut conn).await
}

async fn collab_tables_present(conn: &mut sqlx::PgConnection) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT to_regclass('penfii.doc_collab_state') IS NOT NULL")
        .fetch_one(&mut *conn)
        .await
}

async fn unmaterialised_in(conn: &mut sqlx::PgConnection) -> Result<Vec<String>, sqlx::Error> {
    if !collab_tables_present(conn).await? {
        return Ok(Vec::new());
    }
    let rows = sqlx::query(
        "SELECT page_id::text FROM penfii.doc_collab_state WHERE last_seq > materialized_seq ORDER BY page_id",
    )
    .fetch_all(&mut *conn)
    .await?;
    rows.iter().map(|row| row.try_get::<String, _>(0)).collect()
}

/// Rows that still have no Markdown, per table (empty when the release data step is complete).
pub async fn unconverted(pool: &PgPool) -> Result<Vec<(&'static str, i64)>, sqlx::Error> {
    let mut out = Vec::new();
    for spec in SPECS {
        let count: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM penfii.{} WHERE {}",
            spec.table,
            spec.pending()
        ))
        .fetch_one(pool)
        .await?;
        if count > 0 {
            out.push((spec.table, count));
        }
    }
    Ok(out)
}

pub async fn run(
    pool: &PgPool,
    converter: &dyn LegacyConverter,
    batch: usize,
) -> Result<Report, sqlx::Error> {
    let mut report = Report {
        unmaterialised_pages: unmaterialised_pages(pool).await?,
        ..Report::default()
    };
    if !report.unmaterialised_pages.is_empty() {
        return Ok(report);
    }
    let batch = batch.max(1) as i64;
    for spec in SPECS {
        // The columns are gone once the release step has run: nothing is left to convert.
        if spec.md.is_some() && !column_exists(pool, spec.table, spec.json).await? {
            continue;
        }
        convert_table(pool, converter, spec, batch, &mut report).await?;
    }
    if report.is_clean() {
        let mut tx = pool.begin().await?;
        stamp_text_format(&mut tx).await?;
        tx.commit().await?;
    }
    Ok(report)
}

async fn column_exists(pool: &PgPool, table: &str, column: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns
                        WHERE table_schema = 'penfii' AND table_name = $1 AND column_name = $2)",
    )
    .bind(table)
    .bind(column)
    .fetch_one(pool)
    .await
}

/// The old columns of the tables that now keep a Markdown column: the JSON body and its schema version, with the
/// `*_md` column that replaces them.
const LEGACY_COLUMNS: &[(&str, &[&str], &str)] = &[
    (
        "doc_pages",
        &["content", "content_schema_version"],
        "content_md",
    ),
    (
        "doc_versions",
        &["content", "content_schema_version"],
        "content_md",
    ),
    (
        "doc_templates",
        &["content", "content_schema_version"],
        "content_md",
    ),
    ("doc_comments", &["body"], "body_md"),
    (
        "tickets",
        &["description", "description_schema_version"],
        "description_md",
    ),
    (
        "ticket_comments",
        &["body", "body_schema_version"],
        "body_md",
    ),
    ("messages", &["body", "body_schema_version"], "body_md"),
    (
        "message_versions",
        &["body", "body_schema_version"],
        "body_md",
    ),
];

/// What [`drop_legacy_columns`] did.
#[derive(Debug, PartialEq, Eq)]
pub enum Dropped {
    /// The columns were dropped and the Markdown columns are now NOT NULL.
    Done,
    /// A previous run already did it.
    AlreadyDone,
    /// Rows still have no Markdown (`(table, rows)`): nothing was changed.
    Refused(Vec<(&'static str, i64)>),
}

/// Whether the old JSON body columns still exist (the release step has not completed).
pub async fn legacy_columns_present(pool: &PgPool) -> Result<bool, sqlx::Error> {
    column_exists(pool, "doc_pages", "content").await
}

/// The point of no return of the release: drops the JSON body columns and the Yjs tables, only when every row has its Markdown
/// and no page holds unsaved co-editing edits.
///
/// The check and the drops are one transaction that holds an exclusive lock on the eight tables and the two co-editing
/// tables, so a row or a co-editing change written in between (by a v0.5.4 process that is still running) cannot slip
/// past the check. The old data is then only in the
/// backup the upgrade notes require before `admin-cli migrate`.
pub async fn drop_legacy_columns(pool: &PgPool) -> Result<Dropped, sqlx::Error> {
    if !legacy_columns_present(pool).await? {
        return Ok(Dropped::AlreadyDone);
    }
    let mut tx = pool.begin().await?;
    for (table, _, _) in LEGACY_COLUMNS {
        sqlx::query(&format!(
            "LOCK TABLE penfii.{table} IN ACCESS EXCLUSIVE MODE"
        ))
        .execute(&mut *tx)
        .await?;
    }
    if collab_tables_present(&mut tx).await? {
        sqlx::query(
            "LOCK TABLE penfii.doc_collab_state, penfii.doc_collab_updates IN ACCESS EXCLUSIVE MODE",
        )
        .execute(&mut *tx)
        .await?;
    }
    let mut missing = Vec::new();
    if !unmaterialised_in(&mut tx).await?.is_empty() {
        tx.rollback().await?;
        return Ok(Dropped::Refused(vec![("doc_collab_state", 1)]));
    }
    for spec in SPECS {
        let count: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM penfii.{} WHERE {}",
            spec.table,
            spec.pending()
        ))
        .fetch_one(&mut *tx)
        .await?;
        if count > 0 {
            missing.push((spec.table, count));
        }
    }
    if !missing.is_empty() {
        tx.rollback().await?;
        return Ok(Dropped::Refused(missing));
    }
    for (table, columns, md) in LEGACY_COLUMNS {
        let drops = columns
            .iter()
            .map(|column| format!("DROP COLUMN {column}"))
            .collect::<Vec<_>>()
            .join(", ");
        sqlx::query(&format!(
            "ALTER TABLE penfii.{table} {drops}, ALTER COLUMN {md} SET NOT NULL"
        ))
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("DROP TABLE IF EXISTS penfii.doc_collab_updates")
        .execute(&mut *tx)
        .await?;
    sqlx::query("DROP TABLE IF EXISTS penfii.doc_collab_state")
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Dropped::Done)
}

async fn convert_table(
    pool: &PgPool,
    converter: &dyn LegacyConverter,
    spec: &Spec,
    batch: i64,
    report: &mut Report,
) -> Result<(), sqlx::Error> {
    let pending = spec.pending();
    let closed = if matches!(spec.shape, Shape::Draft) {
        "state = 'SENT'"
    } else {
        "FALSE"
    };
    let select = format!(
        "SELECT ctid::text AS pos, {key} AS key, {json} AS json, {closed} AS closed FROM penfii.{table}
         WHERE {pending} AND ctid > $1::tid ORDER BY ctid LIMIT $2 FOR UPDATE",
        key = spec.key,
        json = spec.json,
        table = spec.table,
    );
    let mut set = format!("{} = $1", spec.md.unwrap_or(spec.json));
    if let Some(hash) = spec.hash {
        set.push_str(&format!(", {hash} = $3"));
    }
    if let Some(schema) = spec.schema {
        set.push_str(&format!(", {schema} = 2"));
    }
    let update = format!(
        "UPDATE penfii.{table} SET {set} WHERE ctid = $2::tid AND {pending}",
        table = spec.table,
    );
    let mut after = "(0,0)".to_string();
    loop {
        // Lock and convert one batch together. A crash leaves complete batches and the rest untouched.
        let mut tx = pool.begin().await?;
        let rows = sqlx::query(&select)
            .bind(&after)
            .bind(batch)
            .fetch_all(&mut *tx)
            .await?;
        if rows.is_empty() {
            tx.commit().await?;
            return Ok(());
        }
        for row in &rows {
            let pos: String = row.try_get("pos")?;
            let key: String = row.try_get("key")?;
            let json: Value = row.try_get("json")?;
            after = pos.clone();
            let closed: bool = row.try_get("closed")?;
            match convert_value(converter, spec, json, closed) {
                Ok((converted, envelope)) => {
                    let mut query = sqlx::query(&update);
                    query = if let Some(envelope) = envelope {
                        query.bind(envelope)
                    } else {
                        query.bind(&converted.markdown)
                    };
                    query = query.bind(&pos);
                    if spec.hash.is_some() {
                        query = query.bind(sha256_hex(&converted.markdown));
                    }
                    query.execute(&mut *tx).await?;
                    *report.converted.entry(spec.table).or_default() += 1;
                    for (kind, count) in converted.losses {
                        *report.losses.entry(kind).or_default() += u64::from(count);
                    }
                }
                Err(reason) => report.failures.push(Failure {
                    table: spec.table,
                    key,
                    reason,
                }),
            }
        }
        tx.commit().await?;
    }
}

fn convert_value(
    converter: &dyn LegacyConverter,
    spec: &Spec,
    mut value: Value,
    closed: bool,
) -> Result<(Converted, Option<Value>), String> {
    match spec.shape {
        Shape::Doc => converter
            .doc(&value, spec.context)
            .map(|converted| (converted, None)),
        Shape::RichText => converter
            .richtext(&value, spec.context)
            .map(|converted| (converted, None)),
        Shape::TicketSnapshot => {
            let fields = value
                .as_object_mut()
                .ok_or("ticket snapshot is not an object")?;
            let converted = match fields.get("description") {
                Some(Value::String(markdown)) => Converted {
                    markdown: markdown.clone(),
                    losses: Vec::new(),
                },
                Some(value) => converter.doc(value, spec.context)?,
                None => Converted::default(),
            };
            fields.insert("description".into(), converted.markdown.clone().into());
            Ok((converted, Some(value)))
        }
        Shape::Draft | Shape::DraftConflict => {
            let body = value.get("body").unwrap_or(&value);
            let converted = if closed && body.as_object().is_some_and(serde_json::Map::is_empty) {
                Converted::default()
            } else if let Some(text) = body.as_str() {
                Converted {
                    markdown: text.to_owned(),
                    losses: Vec::new(),
                }
            } else {
                converter.richtext(body, spec.context)?
            };
            let markdown = Value::String(converted.markdown.clone());
            let payload = if let Some(fields) = value.as_object_mut()
                && fields.contains_key("body")
            {
                fields.insert("body".into(), markdown);
                if fields.contains_key("schemaVersion") {
                    fields.insert("schemaVersion".into(), 2.into());
                }
                value
            } else {
                markdown
            };
            Ok((converted, Some(payload)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Context, Legacy, LegacyConverter};
    use serde_json::json;

    /// A v0.5.4 plain-text message (a webhook post, PFI-050) keeps its address exactly: no backslash before `_`, `*`
    /// or `~`, a table pipe and a Korean particle stay outside it, and a plain address stays as written.
    #[test]
    fn an_old_plain_message_keeps_its_addresses_exact() {
        let source = "배포 https://www.kisa.or.kr/403/form?lang_type=KO&postSeq=10969 확인\nhttps://a.b/x_*y*~z|w https://a.b/c를 https://a.b/c";
        let converted = Legacy
            .doc(&json!(source), Context::Conversation)
            .expect("plain text converts");
        assert_eq!(
            converted.markdown,
            "배포 <https://www.kisa.or.kr/403/form?lang_type=KO&postSeq=10969> 확인\n<https://a.b/x_*y*~z>\\|w <https://a.b/c>를 https://a.b/c"
        );
        assert!(converted.losses.is_empty());
    }
    /// v0.5.4 blanked a deleted Ticket comment to `{}`: it converts to no text, as v0.6 stores a deleted comment.
    #[test]
    fn a_blanked_comment_converts_to_no_text() {
        let converted = Legacy
            .richtext(&json!({}), Context::Conversation)
            .expect("a deleted comment converts");
        assert_eq!(converted.markdown, "");
        assert!(converted.losses.is_empty());
    }

    /// v0.5.4's comment API stored a block document as it came: its text is kept, a code block as a code block.
    #[test]
    fn a_comment_stored_as_a_block_document_keeps_its_text() {
        let body = json!({"schema": "penfii.doc", "version": 1, "blocks": [
            {"id": "a", "type": "codeBlock", "props": {"language": "text"}, "children": [],
             "content": [{"type": "text", "text": "run 1\n  *done*", "styles": {}}]},
            {"id": "b", "type": "paragraph", "props": {}, "children": [],
             "content": [{"type": "text", "text": "after", "styles": {"bold": true}}]},
        ]});
        let converted = Legacy
            .richtext(&body, Context::Conversation)
            .expect("a block document converts");
        assert_eq!(converted.markdown, "```\nrun 1\n  *done*\n```\n\n**after**");
        assert!(converted.losses.is_empty());
    }

    /// Anything else that is not rich text is still reported, so `migrate` stops instead of guessing.
    #[test]
    fn an_unknown_comment_shape_is_still_refused() {
        for body in [
            json!({"text": "x"}),
            json!({"type": "paragraph"}),
            json!({"blocks": "x"}),
            json!([]),
            json!(null),
        ] {
            assert!(
                Legacy.richtext(&body, Context::Conversation).is_err(),
                "{body}"
            );
        }
    }
}
