//! The schema itself: a foreign key to something that grows with what people write needs an index on the referencing
//! side, or deleting one referenced row reads the whole referencing table.

use sqlx::PgPool;

/// Tables that stay small however much is written, so a scan of them costs nothing that matters.
const SMALL: [&str; 2] = [
    // Pinned items of a Project, put there by hand.
    "project_pins(doc_id) -> doc_pages",
    "project_pins(ticket_id) -> tickets",
];

const UNINDEXED: &str = "
SELECT c.conrelid::regclass::text || '(' || (SELECT string_agg(a.attname, ',' ORDER BY k.n) FROM unnest(c.conkey) WITH ORDINALITY k(col, n)
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.col) || ') -> ' || c.confrelid::regclass::text
FROM pg_constraint c
WHERE c.contype = 'f'
  AND c.confrelid = ANY (ARRAY['penfii.messages','penfii.tickets','penfii.ticket_comments','penfii.doc_pages',
                               'penfii.doc_comments','penfii.conversations','penfii.files']::regclass[])
  AND NOT EXISTS (
      SELECT 1 FROM pg_index i
      JOIN pg_attribute lead ON lead.attrelid = i.indrelid AND lead.attnum = i.indkey[0]
      WHERE i.indrelid = c.conrelid AND i.indisvalid
        AND i.indkey[0] = ANY (c.conkey)
        AND (lead.attname <> 'workspace_id' OR cardinality(c.conkey) = 1)
        AND (i.indpred IS NULL OR pg_get_expr(i.indpred, i.indrelid) = '(' || lead.attname || ' IS NOT NULL)'))
ORDER BY 1
";

#[sqlx::test(migrator = "crate::common::GUARD")]
async fn references_to_content_are_indexed(pool: PgPool) {
    crate::common::migrate(&pool).await;
    let found: Vec<String> = sqlx::query_scalar(UNINDEXED)
        .fetch_all(&pool)
        .await
        .unwrap();
    let missing: Vec<&String> = found
        .iter()
        .filter(|reference| !SMALL.contains(&reference.as_str()))
        .collect();
    assert!(
        missing.is_empty(),
        "foreign keys without an index: {missing:#?}\nDeleting a referenced row scans the whole table for each of them. Add in a \
         migration `CREATE INDEX ... ON <table>(<column>)` (with `WHERE <column> IS NOT NULL` when it may be empty); only \
         for a table that stays small whatever people write, add it to SMALL in this test and say why."
    );
}
