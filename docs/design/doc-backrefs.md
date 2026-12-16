# PFI-095 doc backreferences — plan

## Findings
- `doc_page_targets` (derived from Doc bodies by `docs::content::sanitize`, rewritten in `docs::replace_references`) holds only Doc-body refs. Ticket descriptions, ticket comments and Doc comments are not indexed; today `for_doc` lists Doc-body sources only (`core/src/references.rs`).
- Formats: Doc body and Ticket description = `penfii.doc` blocks (`reference` inline `props{kind,id}`, `link` `href`); comments (Doc and Ticket) = rich text (`reference` `attrs{kind,id}`, link mark `attrs.href`, absolute http(s) only).
- No explicit Ticket->Doc link exists (`ticket_origins` is a chat origin; Project DOC pins are Project->Doc). So "explicit links" adds nothing today; the index is the single place to add one later.
- ACL: `visibility::docs/tickets` (trashed/purged tickets and deleted docs excluded), comments are readable with their object.

## Data source
New derived table `penfii.doc_backrefs(target_doc_id, source_kind DOC|TICKET, source_id)` (migration 0008_after_v0_5_4, section "knowledge"; working name 0012; PK all three, index on target). One row per (source, target) = one entry per source object. Rebuilt per source by `refresh_source`: union of
- `reference` nodes of kind DOC (body/description/comments),
- internal links: a link `href` that is a relative `/w/<workspace>/docs?doc=<id>` (or `?doc=` path) in the same workspace. External URLs and plain text are never counted.
The extractor walks the JSON generically so both formats are covered. Hierarchy is not in the table, so a parent/child pair appears only when a real reference exists. Self is dropped. No project filter: "same Project" alone is not a reference, a real reference from the same Project is shown.

## Update triggers (recompute the whole source set; idempotent)
Doc save/materialize/restore (`replace_references`), Doc comment create/edit/delete, Ticket create/update/bulk-write/copy/move, Ticket comment create/edit/delete/purge, Ticket purge (rows deleted). Delete/restore of Docs/Tickets and permission changes need no write: trashed/deleted sources are filtered at read time and ACL is checked per request. Last reference removed => row removed.
Backfill: the migration inserts rows from current `doc_page_targets` (DOC) and scans ticket descriptions/comments and Doc comments in SQL for `reference`+DOC; plus a startup-safe `backfill` function in core (`docs::backrefs::backfill`) used by the migration test; internal links of existing data are picked up on the next edit (documented gap).

## Query / ACL / paging
`GET /v1/docs/{id}/references?kind=DOC|TICKET&cursor&limit` (same route as before, superset): target must be readable (else 404); candidates from `doc_backrefs` for the workspace, live sources only, newest `updated_at,id` first (cap 5000); readable filter in batches (`visibility::docs/tickets`); response `{items, nextCursor, count}` where `count` = readable distinct sources (never counts restricted ones). Items: Doc `{sourceKind,sourceId,title,context,updatedAt}`; Ticket also `key`. MCP `doc_references` gets the same `kind` argument and `count` (parity).

## Client
Replace `DocReferencedBy` in the info panel: two groups (Docs open, Tickets folded), 3 shown then "View all" (expands the loaded list, pages the rest), count in the header, empty group hidden, section hidden when both empty, loading/error shown per group (never as empty). Docs: title; Tickets: key + title. Reuses panel styles; mobile sheet unchanged.

## Decision (lead, 2026-12-09): same Project
KEEP the reading above. Exclusions are relationships that are not references (membership in the same Project, hierarchy, views, search, chat). A real reference from a Doc or Ticket of the same Project is a reference and is listed, exactly like the parent/child rule. No same-Project filter is applied.
