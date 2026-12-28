ACCEPTED (gate G1) by the lead 2026-12-10 09:10 KST — CONTRACT.md sha256 c51fdfd06f4c…, fixtures pfi6/workflow cec45fd.
Lead answers: I2 leave bare URLs as autolinks · I3 ui decides the UX (must show a visible warning naming how many restricted references
could not be kept, offer reload before save; never reuse an old token) · I4 accepted (v0.6 accepts richtext/stub, v0.7 removes) · I5 yes,
0008 is unreleased: append DDL at its end · I6 keep counting /w/<ws>/docs?doc= links for PFI-095 (counting only) · I7 reject ·
I8 accepted · I9 accepted.
Amendment A1 (lead): converter newline handling depends on the target context (2.1): for `conversation` bodies (ticket descriptions,
all comments, messages) a newline inside a text node stays a bare newline (it already renders as a break; no visible backslashes for
people who later edit old chat/comments); only `document` bodies (pages, versions, templates) use the backslash hard break.
`plain_to_markdown(text, context)` and the converters take the context; legacy.json gets cases for both.
Amendment A2: section 10 is frozen at G2 by the lead after maint/ui implement against it; changes before then go through the lead.

# CONTRACT.md — Markdown-first content (PFI-096/097), draft 1 for gate G1

Author: workflow. Base: dev ec9522e. Binding source: contract doc f4a6e33f (Korean) and PLAN.md M1–M11. Inputs merged: inventory-docs.md (knowledge), editor-spike.md (ui), renderer-spike.md (maint). Not yet merged (not present): inventory-tickets.md, inventory-chat.md — section 1 lists what I found myself; tickets/automation add rows, they do not change the rules.
Fixtures: `contracts/markdown-fixtures/{derive,legacy,write}.json` on branch pfi6/workflow (99 cases, section 9). Design comparison with OpenPencil: **not verified** (page unreadable by decision).
Status words: **DECIDED** = follows PLAN/contract doc; **PROPOSED** = my choice, lead may overrule; **OPEN** = needs a lead/owner answer.

---
## 1. Inventory: every place a body is stored or carried (dev ec9522e)

`S`=`server/crates`. Today everything is JSONB; target = `text` Markdown (M1).

| # | Place | Table.column (migration) | Shape today | Code | Target |
|---|---|---|---|---|---|
| 1 | Doc body | `doc_pages.content` (+`content_schema_version`,`content_hash`,`revision_no`) incl. `deleted_at` rows | `penfii.doc` v1 blocks | `S/core/src/docs/{content,mod,history,materialize}.rs` | `content_md text`, hash = sha256(UTF-8 text) |
| 2 | Doc versions | `doc_versions.content` (+hash,`source_revision_no`) | same | `docs/history.rs` | `content_md` |
| 3 | Doc templates | `doc_templates.content` (incl. deleted) | same | `docs/templates.rs` | `content_md` |
| 4 | Doc comments | `doc_comments.body` (tombstoned rows keep body) | rich text v1 | `docs/comments.rs`, `conversation/richtext.rs` | `body_md` |
| 5 | Yjs working copy | `doc_collab_state.snapshot`, `doc_collab_updates.update` (bytea) | Yjs | `docs/collab/*`, `yjs.rs` | dropped in PFI-103 (M11); migration asserts `last_seq = materialized_seq` first |
| 6 | Ticket description | `tickets.description` (+`description_schema_version`) | `penfii.doc` v1 | `work/tickets.rs` (sanitize, `RICHTEXT_MAX_BYTES` 512 KiB) | `description_md` |
| 7 | Ticket comments | `ticket_comments.body` (+`body_schema_version`) | rich text v1 | `work/comments.rs` | `body_md` |
| 8 | Ticket revisions | `ticket_revisions.snapshot` jsonb (+`snapshot_schema_version`, `restore_metadata`) | ticket snapshot incl. description doc | `work/*` revision restore | snapshot keeps its JSON envelope (it is not a body); its `description` member becomes a Markdown string, converted in the same step; `snapshot_schema_version` 2 |
| 9 | Ticket copy/move (PFI-056) | none (transform) | `docs::content::replace_files` on copy (`work/copy.rs:338`) | | text transform on `penfii:file/<id>` (section 3) |
| 10 | Messages (channel/DM/thread) | `messages.body` (+`body_schema_version`) | rich text v1 | `conversation/messages.rs` | `body_md` |
| 11 | Edit history | `message_versions.body` | rich text v1 | same | `body_md` |
| 12 | Tombstones | `messages.body = {"type":"doc","content":[]}` + `deleted_at` | | same | `body_md = ''` + `deleted_at` |
| 13 | Server drafts | `drafts.payload` jsonb (+`payload_schema_version`; CHANNEL/THREAD/DM_COMPOSE), `draft_conflicts.payload` | JSON envelope holding a rich-text body | `drafts.rs` | envelope stays JSON (it carries ids/files too); its `body` member becomes a Markdown string, `payload_schema_version` 2 (converted in the same step) |
| 14 | Browser drafts | localStorage: ticket create draft (`work/ticketDraft.ts`: `description` text + `descriptionDoc` JSON), new-doc draft + attempt (`docs/newDocDraft.ts`) | block JSON v1 | | v2 Markdown, converted once through the server convert endpoint (M10, section 7.6) |
| 15 | Automation writing text | `automation_rule_versions.definition`, `automation_run_steps.params/params_resolved`, `automation_runs.context` (0008) | JSON; actions "message" body (`automation/actions.rs:~518`) and "ticket" description (`text_doc`, ~309) build rich text/Doc from a string | | action params keep the string; the action writes Markdown through the normal write path with `format` explicit (section 6.4). PFI-102 owns the rule editor |
| 16 | Webhooks incoming | none stored apart from the message | `{"text","format":"plain"|"markdown"}` (`core/src/webhooks.rs`) | | unchanged API, new storage (section 6.5) |
| 17 | Webhooks outgoing / events | `domain_events.facts`, `activity_entries.data` | ids + short text facts, **no bodies** (verified: facts carry `mentionedUserIds`, titles; no body copies) | `notify.rs` | unchanged; excerpts via `markdown::excerpt` |
| 18 | Idempotent replays | `commands.result_refs` | full response of the first call incl. body | `platform::replay_outcome` | replay returns the stored response of the *old* shape for already completed keys; keys older than the migration are not replayed across it (the key table is cleared of body-bearing results by the conversion step, section 7.4) |
| 19 | Search | OpenSearch docs/messages/tickets bodies, snippet (4096) | `docs::content::plain_text`, `search/mod.rs:1316,1417` | | `markdown::excerpt`, full reindex after migration |
| 20 | Notifications | `message_mentions` table (occurrence_id, kind, user_id); event facts `mentionedUserIds`; doc comments same | | `notify.rs`, `messages.rs` | derived at write time from the Markdown (section 8); table kept |
| 21 | Back-references (PFI-095) | `doc_backrefs(target_doc_id, source_kind DOC|TICKET, source_id)`, SQL `backref_targets(jsonb)` (0008) | | `docs/backrefs.rs` | Rust extractor (one definition); SQL function dropped in PFI-103 after backfill by Rust |
| 22 | Doc reference targets | `doc_page_targets` (TICKET/DOC/DATABASE_RECORD/USER…), `doc_page_files` | derived | `docs/write.rs replace_references`, `Extracted.files` | derived from Markdown (section 8) |
| 23 | Ticket history/transition rules | read description text | | `work/work_history.rs:54`, `work/transition_rules.rs:319` | `markdown::excerpt` |
| 24 | MCP | `doc_get/doc_create/doc_save/doc_blocks_edit`, doc comment tools, `ticket_create/update/comment/comment_edit`, `message_send/edit`, template tools, `draft_save` | wrapper `{format,value}`; bare string = plain (docs: refused) | `S/mcp/src/{markdown,doc_edit,doc_view,catalog}.rs`, `domains/*` | section 6 |
| 25 | HTTP | conversation routes (`body`,`body_schema_version`), tickets, docs, drafts, templates | | `S/http-api/src/routes/*`, `server/api/openapi.json`, generated `client/packages/contracts` | section 6.1 |
| 26 | Clients | web client; MCP clients (penfii-dev/-cl connectors, ChatGPT connector) | | | section 6.6 consumer list |

Not carrying bodies (verified): `docs/home.rs`, `references.rs` (titles only), `visibility.rs`, `work/ticket_lifecycle.rs` purge of `doc_page_targets`.
**OPEN-I1** (tickets/chat/automation inventories pending): rows 6–13 and 15 get cross-checked when `inventory-tickets.md`/`inventory-chat.md` arrive; any extra body column they find is converted by the same rule.

---
## 2. Syntax profile (DECIDED unless marked)

Parser = CommonMark 0.31 + GFM subset. Server uses pulldown-cmark 0.13 (options: tables, strikethrough, tasklists, **no** smart punctuation, **no** footnotes, **no** raw HTML events rendered); client uses the same grammar through react-markdown + remark-gfm (M4). Both must agree on the fixtures; any disagreement is a fixture bug first.

Supported: paragraphs, ATX headings 1–6, emphasis/strong/strike, inline code, fenced code (language label; a `mermaid` fence is a diagram), block quotes, ordered/bullet lists (nesting), GFM task lists, GFM tables, thematic break, links, autolinks `<https://…>` and bare `https://…`, images (files only, section 3), hard break (two trailing spaces or backslash), emoji (Unicode as typed; `:shortcode:` shown as emoji only by the renderer, never rewritten in storage).
Never rendered: raw HTML (block or inline) is shown as its literal characters, never as markup (fixtures `raw-html-block`, `mention-html-anchor-is-inert`); `javascript:`/`data:`/`vbscript:`/`file:`/`//host`/credentialed URLs render as plain text. Footnotes, math, definition lists, `<details>`: stored as written, shown literally.
Allowed link schemes: `https`, `http`, `mailto`, in-app relative paths (`/x`, `#x`), and the internal scheme `penfii:` (section 2.2/3). Nothing else is a link.
Never interpreted: anything inside inline code or fences (no mention, reference, file, emoji).

### 2.1 Line breaks per context (DECIDED)
| Context (Renderer/Editor) | Single newline | Areas |
|---|---|---|
| `document` | CommonMark soft break (a space) | Docs body, templates, versions |
| `conversation` | shown as a line break | ticket description, ticket/doc comments, chat, DM, threads |

The context is chosen by the area, never by the content, and is **not stored**. A blank line is a paragraph break in both. Preview and the saved read view call the same renderer with the same context (G2 interface). The server's derived excerpt treats both as a space.

### 2.2 Reference grammar (M6; DECIDED, labels PROPOSED)
Only ordinary Markdown link syntax with the internal scheme `penfii:` and kind + id, **never a title or name**:

| Meaning | Stored form | Notifies |
|---|---|---|
| person mention | `[@](penfii:user/<uuid>)` | **yes** (when newly present, section 5.4) |
| Ticket reference | `[#](penfii:ticket/<uuid>)` | no |
| Doc reference | `[doc](penfii:doc/<uuid>)` | no |
| database record reference (legacy kind `DATABASE_RECORD`, no producer in app flows) | `[record](penfii:record/<uuid>)` | no |
| file / image | `[name](penfii:file/<uuid>)`, `![name](penfii:file/<uuid>)` | no (section 3) |
| hidden target (M7) | `[…](penfii:restricted/<token>)` | no (section 4) |

Rules:
1. The **stored label is neutral and ignored**: the reader resolves the current title/name with their own permissions. Writers (Editor, converter, MCP) emit exactly `@`, `#`, `doc`, `record`. The server accepts any label text on input (a client or an MCP caller may send a different one) **but never trusts it**: on write it **rewrites the label of every well-formed `penfii:user|ticket|doc|record` link to the neutral label**, so a title or name can never be stored via a label (this is the one permitted normalisation; it is idempotent and listed in the exact-round-trip exception, 5.6). A file label is the file name as the author typed it and is not rewritten (it is not a secret: the author attached it).
2. Grammar of the destination: `penfii:<kind>/<uuid>` where `<kind>` ∈ {`user`,`ticket`,`doc`,`record`,`file`,`restricted`}, `<uuid>` = 8-4-4-4-12 hex, case-insensitive (derived ids are lower-case; stored text is rewritten to lower-case during label normalisation). No query, fragment, extra segment, or other kind (`team`, `channel`, `group`, `here` do not exist; fixtures `mention-unknown-kind`, `mention-extra-segment`).
3. A link whose destination is `penfii:` but not well-formed is **invalid**. On write the server **rejects** it with 422 `reference_invalid` (index of the offending link in `details`) — except in code spans/fences, where nothing is a reference. On *read of old/converted data* an invalid link is shown as the literal label (never as a link) by the renderer.
4. Recognised forms: inline `[l](dest)`, `[l](<dest>)`, `[l](dest "title")` (title ignored), reference-style `[l][r]` + `[r]: dest`. **Not** a mention/reference: autolink `<penfii:…>`, bare text, raw HTML `<a href>`, an image `![x](penfii:user/…)` (an image may only carry a file; 422 `reference_invalid`), backslash-escaped `\[`, anything in code. (Fixtures: `mention-*`.)
5. Ordinary `https://…` links, including links to Penfii web URLs, stay plain links: never expanded into chips, never notify, never leak a title. (PFI-095, **DECIDED** by the lead in round 7: for back-references only, the extractor counts a link whose destination is `/w/<ws>/docs?…doc=<uuid>` or `/w/<ws>/projects/<p>/docs?…doc=<uuid>`, either path also as an absolute URL whose origin equals the instance's `PENFII_PUBLIC_URL` (fixtures: `defaults.publicOrigin`), as a DOC source; this is counting only, permission rules unchanged; fixtures `doc-link*`.)
6. A mention in Markdown written by hand is a mention, same as one picked from the menu. Plain text `@name` is never a mention. Webhooks cannot notify (6.5).
7. Per-occurrence identity: the old `occurrenceId` is replaced by the **ordinal** of the user link in document order (derived, not stored in the text); `message_mentions.occurrence_id` is filled with a UUIDv5(message_id, ordinal) so the table keeps its keys.

### 2.3 Escaping (M3; DECIDED)
Old plain text is converted so it can never become formatting/mention: `escape_plain(text)` backslash-escapes characters **only where Markdown could act on them** (inline: `` ` * _ [ ] < > ~ \ | `` and `:` before a word char; line start: `# `, `- `, `+ `, `* `, `1. `/`1) `, `> `, `=== `, `---`, `| `, 4-space indent, ``` fences; `@` is not escaped (not syntax); bare `https://…` is **not** escaped (see OPEN-I2). Newlines in a text node become hard breaks (`\` + newline) so they survive the `document` context. Fixtures `legacy.json` rt-literal-specials, rt-line-start-specials, rt-newline-in-text.
**OPEN-I2**: old plain URLs were *not* links in rich text (only `link` marks were). Escaping bare URLs would be the strictest reading of M3; I propose to leave them as autolinks (a plain URL becoming clickable is a formatting change but is neither a mention nor a reference). Lead decides.

---
## 3. Files and attachments (DECIDED form, PROPOSED checks)

Form: `![alt](penfii:file/<uuid>)` for images (and video/audio, the viewer chooses by the file's kind), `[name](penfii:file/<uuid>)` for others. The old path `/v1/files/<id>/content` is **not** a file reference any more; as text it is an ordinary relative link (fixture `legacy-file-url-is-plain-link`). The renderer maps `penfii:file/<id>` to the download/preview URL itself; external image URLs are never fetched (shown as link).
Server check on write (the real attachment relation): every `penfii:file/<id>` must be (a) already attached to this object (`doc_page_files`, `ticket_attachments`, `message_attachments` for an edit), or (b) listed in the request's `fileIds`/attach step by a caller who may use that file (uploader or member with access, same rule as `files/binding.rs`). Otherwise 422 `file_unusable` with the index; **no silent drop** (today `filter_files` drops silently; that behaviour ends — knowledge's Q4 answered: reject). A file the caller cannot see is `file_unusable` without revealing existence.
Derived: `files` = set of file ids → `doc_page_files`, orphan grace logic unchanged.
Template creation: `strip_files` becomes a text transform: links/images whose destination is `penfii:file/…` are replaced by their label text. Ticket copy/move: file refs are rewritten to the copied attachment ids by a Markdown-aware replacement over the parsed destinations (never regex over raw text; code spans untouched).
Pending uploads: the Editor inserts the link only when the upload finished (FileProvider contract, section 10).

---
## 4. Permission-safe editing (M7; DECIDED shape, PROPOSED mechanics)

Principle: the server never sends a viewer an id they may not learn. Stored text always holds the real ids; **viewer text** replaces hidden ones.

4.1 Which references are hidden for a viewer: `penfii:ticket|doc|record/<id>` the viewer cannot read (use `visibility::*` check per distinct id, batched, ≤100 distinct ids per body — beyond that, all unchecked ones count as hidden); `penfii:file/<id>` the viewer cannot use. **`penfii:user/<id>` is never hidden** (members of a workspace know each other; an id of a user who left is shown as before).
4.2 Replacement: `[…](penfii:restricted/<token>)` with label `restricted` for refs, and keeping the author's label for files is **not** allowed (a file name may leak) → `[restricted](penfii:restricted/<token>)` also for files; image form `![restricted](…)`.
4.3 Token: opaque, URL-safe, ≤ 64 chars: `base64url(ordinal ‖ HMAC-SHA256(server_key, object_kind ‖ object_id ‖ revision ‖ viewer_id ‖ ordinal)[..16])`. Bound to object + revision + viewer + position; not reversible by the client; the server key is the existing session/HMAC secret family (no new secret to deploy; rotated key invalidates open editors, who get 409 and reload).
4.4 Saving text that contains placeholders requires `expectedRevision` (always required for saves of existing bodies when any placeholder is present; for docs, versions already require it). The server loads the stored revision the viewer's text came from (`expectedRevision`), recomputes the tokens for that viewer, and replaces each token by the stored link of that position. Rules: a token not issued for (object, revision, viewer) → 422 `restricted_token_invalid` (forged/unknown/other revision); a placeholder the editor **deleted** is deleted for real (the editor may remove what they cannot see: their right to edit the page is unchanged; the ACL is not relaxed); a placeholder moved is moved; duplicated placeholder → 422 `restricted_token_invalid` (a hidden ref cannot be multiplied by the client). If the stored revision moved on (`expectedRevision` is stale) the ordinary 409 `version_conflict` applies **before** token handling; the client reloads and its unsaved text is merged by the client against new viewer text — placeholders from the old text are dropped by that merge, which the Editor must surface as a warning (OPEN-I3: ui decides UX; contract: never silently reuse an old token).
4.5 Every output that returns a body or a derived text applies 4.1–4.2 per viewer: HTTP reads, MCP reads (`doc_get`, `ticket_get`, comments, messages, version/revision/history views), search snippets and excerpts (excerpt of a placeholder is empty), copy-to-clipboard text, notification text, webhook outputs, error messages and `details` (never echo a hidden id). Derived reference lists (`references`, `backrefs`) keep their existing rule: source not readable = absent, no count.
4.6 Caches: client caches keyed by (object id, revision, viewer id); on permission/session change (`userBoundary`, workspace switch, role change event) body caches are dropped and re-fetched. Server: `ETag` of a viewer body = hash of the viewer text (not of the stored text); stored `content_hash` stays the hash of the stored text and is what `expectedRevision`/versions use.
4.7 Hidden at write time: the writer may submit a `penfii:ticket/<id>` they cannot read? **No**: 422 `reference_forbidden` (cannot forge a reference to something they cannot see). Exception: ids that appear in the stored revision are restored via tokens only, never via raw ids.
4.8 Idempotency/derived data: derived data (mentions, refs, files, backrefs) is computed from the **stored** text, never from viewer text.
4.9 **Doc Version restore** (M69) is one server operation (`POST /v1/docs/{id}/versions/{versionNo}/restore`, `doc_version_restore`, the web History's Restore), never a client-side read-then-save: the Version's **stored** text becomes a new revision, so hidden and gone references stay exactly as stored (not shown, not counted, not dropped, no `reference_forbidden`: they were not written by the restorer), and 4.8 applies. A file that the restorer cannot read and that the page does not already carry gets no new attachment row (no new read path). The page it overwrites is first kept as a Version unless a Version holds it. The answer, audit entry and events carry no id, title or count of a hidden reference; no mention, notification or search text is made from a restore beyond what a save makes.

---
## 5. Write contract (DECIDED unless marked)

5.1 **Limits unchanged**: message `message_body_max_bytes`; ticket description/comments `RICHTEXT_MAX_BYTES` 512 KiB (UTF-8 bytes of the Markdown text); Doc `doc_body_max_bytes`; MCP: `DOC_TEXT_MAX_CHARS` 200,000 for docs, 20,000 bytes for ordinary strings such as a Ticket description or comment (messages and message drafts use the message limit, so a message can be edited in either place). Limits count **UTF-8 bytes of the stored text** (fixtures `limit-*`). Over limit: 422 `body_too_large` with the limit in `details`. NUL (`U+0000`) → 422 `body_invalid_character`; lone surrogates cannot occur in UTF-8; other control characters are kept.
5.2 **Empty / files-only**: a body that is empty or whitespace-only is `body_empty` (422) **unless** the object has files (messages only; as today). A files-only message stores the text exactly as sent. Ticket description and doc content may be empty (`''`).
5.3 **Tombstones**: deleted message → `body_md = ''`, `deleted_at` set, previous text archived in `message_versions` as today; edit history, attachments and read models unchanged. A deleted comment keeps its row (body kept for audit as today, hidden from readers).
5.4 **Events (M12)**: mention notifications run on channel messages, DMs, thread replies and Doc comments. On create, they use the distinct person mentions in the new text. On edit, they use newly present people relative to the previous stored text. They are delivered only when the recipient can still read the subject. The logical key is `mention:{object}:{user}` for messages and `doc-mention:{comment}:{user}` for Doc comments. Ticket descriptions, Ticket comments, Doc bodies, drafts, Preview, Editor selections, conversion and version/revision restore do not notify for mentions. Webhook and automation posts do not notify for mentions. Conversion emits no domain event.
5.5 **Revision / idempotency**: `expectedRevision` (docs `revision_no`, tickets `revisionNo`, comments/messages edit `expectedVersion`) semantics unchanged; `idempotencyKey` fingerprint = sha256 of the request's canonical fields **with the exact Markdown text**; same key + same bytes replays; same key + other bytes = `idempotency_conflict` (fixture `idempotent-replay`).
5.6 **Exact round-trip**: the server stores exactly the UTF-8 text sent: no trim, no newline normalisation (CRLF kept; renderers treat `\r\n` as `\n`), no re-serialisation, no Unicode normalisation. **Only normalisation**: the well-formed internal links of 2.2 rule 1 (neutral label, lower-case id). A body that has none is byte-identical on read (fixtures `no-trim`, `crlf-kept`, `unsupported-syntax-kept`). Validation (limits, `penfii:` grammar, ACL, files) never rewrites anything else; derived-data extraction is a separate pure function over the stored text (section 8) and never modifies it.
5.7 Never store Markdown as structured JSON: the column is `text`; derived tables (`doc_page_targets`, `doc_page_files`, `doc_backrefs`, `message_mentions`, OpenSearch) are rebuildable from the text.

---
## 6. API / MCP versioning (PROPOSED; compat boundary OPEN-I4)

6.1 **HTTP**. New field names, so an old client can never be misread: request/response fields `bodyMd` (messages, comments, doc comments, thread replies), `descriptionMd` (tickets), `contentMd` (docs, versions, templates). The old fields (`body`, `description`, `content` as objects, `body_schema_version`) are **removed in the same release**; a request carrying an old field gets 400 `content_field_renamed` with `hint` = the new field name and "see docs/api.md#markdown". Consumers: the web client ships with the server (no skew inside a release); no other HTTP consumer is known (inventory: nobody else). `server/api/openapi.json` + generated contracts change accordingly. No content-version response header is sent (M19: the field names are the version; the `Penfii-Content-Version` header proposed here was struck). Metadata/summary reads (no body) are unchanged; list endpoints return an excerpt field `excerpt` (≤ 200 chars, plain) instead of bodies where they do today.
6.2 **MCP tools** keep names (so connectors keep working) and the wrapper `{"format":"markdown"|"plain"|"richtext","value":…}` for every write input:
- `markdown` → stored as sent (validated), `plain` → `escape_plain(value)`, `richtext` → **accepted for one minor release** (section 6.7): converted by the knowledge converter, result carries `warnings:["richtext_deprecated"]`.
- A **bare string** (today = plain in tickets/messages, refused in docs) is **refused for every write** with 422 `content_format_required` and `hint: send {"format":"markdown"|"plain","value":"…"}`. Never silently reinterpreted (decided contract). The tool descriptions/instructions say so.
- Reads: `doc_get`/`ticket_get`/comment/message reads return the viewer Markdown string under the same key names as today, **plus `format:"markdown"`** and `contentVersion:2`; `representation` values: `markdown` (default now; exact stored text with placeholders), `metadata`, `richtext` and `block` are removed at G3 (there is no reverse converter, no dual storage): error `representation_removed` with a hint to use `markdown`; `block` goes with `doc_blocks_edit`.
6.3 **`doc_blocks_edit` replacement** (**PROPOSED** name `doc_text_edit`; `doc_blocks_edit` kept as a stub that returns 410-style `tool_replaced` with hint for one minor, then removed): input `{docId, expectedRevision (required), edits:[{op:"replace", find:string, with:string, occurrence?: 1-based int}|{op:"insert_after"|"insert_before", find, text}|{op:"replace_range", start:int, end:int, with}], maxEdits 50}`. Semantics: applied **in order** to the running text of the revision named by `expectedRevision`; `find` must match **exactly once** unless `occurrence` is given; zero matches → `edit_no_match`, several → `edit_ambiguous` (`matches` count, never the matched text of hidden parts); stale revision → `version_conflict`; whole call is atomic: any failure saves nothing. Offsets are UTF-8 byte offsets, on char boundaries. Edits run on the **viewer text** (placeholders are literal text to match around; editing inside a placeholder link → `edit_touches_restricted`), then go through 4.4. Result: new `revisionNo`, `contentHash`, `changed:{start,end}` ranges. Fixtures `doc-text-edit-*`. Replaces the block-id model; `doc_view.rs`, block/markdown "losses" views disappear.
6.4 **Automation actions** (PFI-066~073): rule params stay strings; the message/ticket action declares `format` in its params (`markdown`|`plain`, default `plain` for rules saved before the release: the migration writes `format:"plain"` into existing action params explicitly so nothing changes meaning). The action writes through the normal path with that format; actions can never mention (string `penfii:user` links in `markdown` params are accepted only when the rule author may mention, same rule as a human writer; PFI-102 decides if variables may expand into links — expansion output is escaped with `escape_plain`).
- Transition comment (PFI-064): the comment a transition asks for is a Ticket comment, stored as Markdown through the same rules (restricted restore, size, file links, back-references). The web dialog sends Markdown; MCP `ticket_change_status`/`ticket_move` `comment` takes `{format,value}` (a bare string stays plain); the Automation `change_status` comment is plain. Written by a rule, it is authored by Penfii Automation.
6.5 **Webhooks (PFI-051)**: incoming `{text, format?}`: no format = `plain` literal (stored `escape_plain(text)`), `markdown` opt-in (stored as sent, validated; `penfii:` user links are **dropped from derived mentions** and the post is stored as sent — a webhook author has no mention right; `penfii:` ticket/doc links need the webhook's channel scope: **PROPOSED** reject with `reference_forbidden`, simplest and safe). Delivery-key idempotency unchanged. No new keys in the body schema.
6.6 **Deployed consumer inventory**: (1) the web client (ships together); (2) MCP clients through the gateway — penfii-dev, penfii-cl and external connectors: they send bare strings today (tickets/messages) or the wrapper; (3) incoming webhook callers (text/format); (4) ChatGPT file-input doc (`docs/mcp-chatgpt-file-input.md`, no body semantics). Anything else = unknown; the migration hint is the only channel (error `hint` + `docs/mcp-tools.md` update + CHANGELOG). Where each consumer reads or writes Markdown, and the evidence for it: [consumers.md](consumers.md) (PFI-103 #5).
6.7 **Time-boxed compat boundary (OPEN-I4, PROPOSED)**: `richtext` format accepted on MCP writes and `doc_blocks_edit` stub for **one minor release** after the Markdown release (v0.6 → removed in v0.7), then both return `format_removed`. Removal condition: no MCP write with `format:"richtext"` in the audit log for 14 days, or the version number, whichever is first for lead. No dual storage at any point: richtext input is converted at the door.
6.8 Errors: all new codes use the existing error envelope `{code, message, details, hint?}`; every error from a retired shape contains a `hint` with the migration path.

---
## 7. Data migration (M1/M2/M3)

7.1 **Columns** (DDL appended to the end of `database/migrations/0008_after_v0_5_4.sql` **only if still unreleased** — CONTRACTS.md has no release note and v0.5.4 is the last release, so it is unreleased; **OPEN-I5** lead confirms; otherwise a new `0009_markdown.sql`): add nullable `text` columns beside the JSON ones: `doc_pages.content_md`, `doc_versions.content_md`, `doc_templates.content_md`, `doc_comments.body_md`, `tickets.description_md`, `ticket_comments.body_md`, `messages.body_md`, `message_versions.body_md`. Schema-version columns: value 2 = Markdown. New bodies are written to `*_md` only (and the JSON column is set to `NULL`/default `'{}'`, never read again: **no JSON fallback read path once converted**, M1). PFI-103 drops the JSON columns, `backref_targets(jsonb)`, Yjs tables. `ticket_revisions.snapshot` and `drafts.payload`/`draft_conflicts.payload` are rewritten in place (JSON envelope kept, body member → string, `*_schema_version` → 2).
7.2 **Conversion step** (M2): Rust, in `apps/admin-cli` `migrate` after the SQL migrations (`core::markdown_migration::run(pool, opts) -> Report`), driven by the normal `admin-cli migrate`. Order: (0) preflight: assert no Yjs page has `last_seq > materialized_seq` (M11) — report page ids and stop; (1) docs, versions, templates, doc comments; (2) tickets, ticket comments, ticket revision snapshots; (3) messages, message versions; (4) drafts + conflicts; (5) automation params `format` stamping; (6) derived rebuild (`doc_page_targets`, `doc_page_files`, `doc_backrefs`, `message_mentions` rows are **kept** — they were derived from the same ids; only `doc_backrefs` is rebuilt by Rust and compared with the SQL-derived rows: mismatch is reported); (7) mark `search` indices stale → `request_reindex` (existing admin-cli reindex command; run once at the end).
7.3 **Batching/idempotency/retry**: per table, keyset batches (default 500 rows, `--batch`), `WHERE *_md IS NULL AND <json> IS NOT NULL ORDER BY id`; each batch one transaction that writes `*_md` (+hash) for its rows; a crashed run resumes by the same predicate; running twice is a no-op. Source JSON is never deleted or changed by the step (dropped later by PFI-103 after the release has been verified). Per-row failure (converter error, size limit exceeded, invalid JSON): the row is **skipped and reported** `(table, id[, version_no], reason)`; at the end the step prints counts + ids (cap 200 listed) and exits non-zero, the release migration stops (service does not start on a partial conversion; `core-api` startup check `markdown_conversion_complete` refuses to serve while any `*_md IS NULL AND json IS NOT NULL` row exists). Rows over the new byte limit are converted anyway if they were valid under the old limit (limit applies to new writes only).
7.4 **Preserved**: `revision_no`, `source_revision_no`, version numbers, timestamps (`updated_at` untouched: the step bypasses the triggers that bump it), `content_hash` recomputed = sha256(text) (versions keep hash/number pairing: `source_revision_no` unchanged), events/notifications **none**, `deleted_at` rows and tombstones converted, deleted pages converted. Replay results (`commands.result_refs`) holding old-shape bodies are deleted for keys of completed body-writing commands (a retry after the upgrade then re-executes; documented, accepted: keys are short-lived).
7.5 **Mapping rules** (the knowledge converter, signature in 7.7): see `legacy.json` (27 cases). Losses allowed (reported in aggregate in the step log: counts per kind): text colour, background colour, underline, alignment, cell merge/width, block `props` not expressible, paragraph children flattened. Never lost: text, code (+language), list/check state, table cell text (pipes escaped), file/image/media (as `penfii:file`, alt = name/caption), references/mentions (as 2.2, neutral labels — labels stored in old JSON are discarded), headings, quotes, dividers, history, permissions, drafts. Plain text escaped per 2.3. Heading ids `#blockId` links are dead (renderer slug ids).
7.6 **Browser drafts (M10)**: new endpoint `POST /v1/markdown/convert` `{ "from": "doc_v1" | "richtext_v1", "value": <json> }` → `{ "markdown": string, "losses": [...] }`; auth required, rate limited, size ≤ 1 MiB, **pure function, stores nothing, resolves nothing** (references are converted by id only; no ACL check is needed because ids are not looked up; hidden ids never come back since the draft belongs to the same user who typed them). The client reads a `penfii.*` local draft with v1 shape once, calls the endpoint, writes it back as v2 `{v:2, markdown}`; failure keeps the v1 draft untouched and shows the v1 text as plain text through `plainText` fallback in the editor (nothing lost). Unsaved content of old open clients: they speak the old shape to the new server → 400 `content_field_renamed`, their local text is not lost (browser state); a service worker/reload brings the new client. No second converter in TypeScript.
7.7 **Converter interface** (knowledge writes it; I wire it). Placement: new file `server/crates/core/src/legacy_markdown.rs` (declared `pub mod legacy_markdown;` in `core/src/lib.rs`), next to, not inside, `markdown.rs` (which stays the Markdown→rich text/Doc direction until PFI-103 removes it). No new dependencies; may use pulldown-cmark only if needed.
```rust
pub struct Converted { pub markdown: String, pub losses: Vec<Loss>, pub files: BTreeSet<Uuid> }
pub struct Loss { pub kind: &'static str /* "textColor", "underline", ... */, pub count: u32 }
pub enum ConvertError { Invalid(&'static str), TooDeep }            // never panics on stored data
pub fn doc_v1_to_markdown(content: &serde_json::Value) -> Result<Converted, ConvertError>;      // penfii.doc blocks: docs, versions, templates, ticket descriptions
pub fn richtext_v1_to_markdown(body: &serde_json::Value) -> Result<Converted, ConvertError>;     // {"type":"doc",…}: messages, comments, webhook-origin messages
pub fn escape_plain(text: &str) -> String;                                                        // M3, also used by MCP format:"plain" and webhooks
pub fn plain_to_markdown(text: &str) -> String;                                                   // = escape_plain + newline→hard break
```
It is pure (no I/O, no clock), deterministic, idempotent per input, and tested against `contracts/markdown-fixtures/legacy.json` (`source` → `markdown`, `losses`). References are emitted with neutral labels; file blocks use `penfii:file/<id>` extracted from `props.url`.

---
## 8. Derived data (pure Rust, one definition)

New module `server/crates/core/src/mdderive.rs` (mine): 
```rust
pub struct Derived {
    pub mentions: Vec<Mention>,          // { ordinal: u32, user_id: Uuid }, document order, code excluded
    pub refs: Vec<Ref>,                  // { kind: RefKind(Ticket|Doc|Record), id: Uuid }  (deduped, ordered)
    pub files: BTreeSet<Uuid>,
    pub doc_links: BTreeSet<Uuid>,       // in-app Doc links counted for back-references (2.2 rule 5)
    pub invalid: Vec<InvalidRef>,        // { index: u32, reason } for 422 reference_invalid
    pub restricted: Vec<Token>,
}
pub fn derive(markdown: &str) -> Derived;
pub fn excerpt(markdown: &str, max_bytes: usize) -> String;       // plain text: syntax stripped, code fences dropped, labels of references -> '@' '#' '' per kind, placeholder -> '', whitespace collapsed, truncated on a char boundary with '…'
pub fn normalise_references(markdown: &str, ids_lowercase_and_neutral_labels: ()) -> String;  // the only rewriting, 2.2 rule 1; byte-offset splice over parser ranges, never re-serialises
pub fn backref_targets(markdown: &str) -> BTreeSet<Uuid>;         // refs(Doc) ∪ doc_links
```
Implementation: pulldown-cmark offset iterator (`into_offset_iter`) so rewriting is a splice of exact byte ranges; code spans/fences excluded by event kind; reference-style definitions resolved by the parser. `refresh_source` (`docs/backrefs.rs`) calls `backref_targets`; the SQL function is only used by the already-merged 0008 backfill for legacy JSON and is dropped in PFI-103 (the Rust step recomputes and compares). PFI-095 rules unchanged: DOC or TICKET source (doc bodies/comments, ticket description/comments), per-source dedupe, chat/DM/threads excluded. Search body = `excerpt(markdown, doc_body_max_bytes)`; snippets keep server highlighting over that text.

---
## 9. Shared fixtures (M5)

Location: **`contracts/markdown-fixtures/`** at the repo root (outside `server/` and `client/` so both sides read it; both test harnesses load by relative path from repo root: Rust `concat!(env!("CARGO_MANIFEST_DIR"), "/../../../contracts/markdown-fixtures/…")`, vitest `new URL('../../../../../contracts/…', import.meta.url)`). Files (valid JSON, UTF-8):
- `derive.json` — 43 cases `{id, context, markdown, derived:{mentions:[{ordinal,userId}], refs:[{kind,id}], files:[uuid], docLinks:[uuid], backrefDocs:[uuid], invalid:int, excerpt}, excerptMax?, note}` + `ids` table (the fixed uuids). Rust asserts `derive()`/`excerpt()` equal; TS asserts the renderer finds the same mention/ref/file anchors (data attributes) and the excerpt helper matches.
- `legacy.json` — 27 cases `{id, kind:"richtext"|"doc", source:<old JSON>, markdown, losses:[kind…]}` for the converter (Rust only; TS never converts, M10).
- `write.json` — 30 cases `{id, surface, request, expect}`: limits, empty/files-only, tombstone, round-trip, format/versioning errors, webhook, doc text edit, idempotency, file/mention checks. Every case is run: text-only cases (`any`, `limitBytes`) by `core::mdbody`'s unit test, the rest by the integration test of its surface (HTTP in `work/ticket_files.rs`, MCP in `mcp_content.rs` and `mcp_doc_text_edit.rs`, webhooks in `webhooks.rs`); `common/write_fixtures.rs` fails when a case has no runner. TS uses the error codes list.
Total 99 (≥30). Gaps I know and will add in step 2 before G3 (not blockers for G1): ticket-comment mention diff on edit, `restricted` placeholder issue/restore cases (need the token function — issue/restore fixtures use a test key), reference-style link with title, 100-id hidden batch, Mermaid fence at limit, bidi/RTL text. Renderer-only safe-render cases (javascript: URL, external image, huge table) live in maint's tests and are mirrored as `derive.json` cases with an `excerpt` only.

---
## 10. Public interfaces (PROPOSED; frozen at G2)

### 10.1 Renderer (PFI-098) — adopts maint's `MarkdownViewProps` with these additions
```ts
export type MarkdownContext = 'document' | 'conversation'   // 2.1
export type RefKind = 'user' | 'ticket' | 'doc' | 'record' | 'file' | 'restricted'
export type ParsedRef = { kind: RefKind; id: string }        // id = uuid, or the opaque token for 'restricted'
export type RefResolution =                                  // what the app knows for the viewer NOW (permission-aware)
  | { state: 'ok'; label: string; href?: string; icon?: string }    // current title/name; href = in-app path
  | { state: 'restricted' }                                         // neutral "restricted" chip, no id shown
  | { state: 'missing' }                                            // deleted/unknown: neutral chip
  | { state: 'loading' }
export type FileResolution = { state: 'ok'; kind: 'image'|'video'|'audio'|'file'; name: string; url: string; mime?: string; size?: number } | { state: 'restricted' | 'missing' | 'loading' }
export type MarkdownViewProps = {
  source: string
  context: MarkdownContext
  density?: 'comfortable' | 'compact'
  headingIdPrefix?: string
  resolveRef?: (ref: ParsedRef) => RefResolution            // sync, from a cache the app fills via <RefPrefetch/>; never network inside render
  resolveFile?: (id: string) => FileResolution
  onRefsFound?: (refs: ParsedRef[]) => void                 // renderer reports the distinct refs it parsed (so the host can prefetch via POST /v1/workspaces/{id}/references/resolve)
  onOpenRef?: (ref: ParsedRef) => void                      // click on a chip (host navigates); default = href
  onHeadings?: (list: { id: string; level: number; text: string }[]) => void
  renderLink?: (href: string, children: ReactNode) => ReactNode | undefined   // kept for ordinary links
}
export function parseRefs(source: string): ParsedRef[]       // sync, no JSX, tiny; same grammar as 2.2 (shares derive.json)
export function markdownExcerpt(source: string, max: number): string   // = server excerpt rules (derive.json "excerpt")
```
Rules the renderer must pass on fixtures: 2.2 grammar exactly (invalid `penfii:` link → literal label text, never a link; hidden → chip "restricted"); `user` chip says "@<name>" only when `ok`; `ticket`/`doc` chip never shows an id; stored label never displayed; code never parsed; external image never fetched; same output for Preview and read. `data-ref-kind`/`data-ref-id` attributes on chips for tests.
**Dependency on server**: `POST /v1/workspaces/{id}/references/resolve` exists (items ≤ 100, kinds TICKET/DOC/USER) and is the batch resolver; step 2 adds `RECORD`, `FILE` (name/kind/size only for files the viewer may use) — **PROPOSED** and in G3, until then the host resolves files from the attachment lists it already has.

### 10.2 Editor (PFI-099) — adopts ui's `MarkdownEditorProps/Handle` as written in editor-spike.md with these contract points
- `value`/`onChange` exact text (5.6); the Editor inserts links in the 2.2 forms with neutral labels; never inserts a file link before the upload finished; keeps a `penfii:restricted/<token>` link as an **atomic opaque token** (cannot be edited inside; delete/move whole; Preview shows the neutral chip; copy of a selection containing it copies the token — which is only valid for this viewer+revision, harmless elsewhere).
- Providers: `mentions.search(query, signal, kind?)` → `{kind:'USER'|'TICKET'|'DOC', id, label, sublabel?}` (label for the menu only, never inserted); `files.upload(files)` → handles whose `result: {id, name, kind}`; `templates.load(id)` → Markdown **text** (server returns `contentMd` with files stripped, 3).
- Saving: the host owns `expectedRevision`; the Editor exposes `hasRestricted(value): boolean` so the host sends `expectedRevision` always when true (4.4).
- `renderPreview` = the host passes `<MarkdownView context={context} … />` with the same `context`; **interface decision**: injected prop (keeps the Editor free of the heavy renderer chunk; PFI-098's component is lazy).
- Drafts: the host owns draft persistence; v2 shape `{ v: 2, markdown: string, savedAt }` under the existing key names (`penfii.*`, cleared by sign-out); v1 → v2 only through the convert endpoint (7.6); server drafts (`/v1/drafts`) carry `bodyMd`.
- Submit modes, keyboard, IME rules: as in editor-spike.md (unchanged, they are product behaviour from the contract doc).
`EditorContext` ↔ `MarkdownContext`: `doc`→`document`; every other value → `conversation`. Doc templates and versions render with `document`.

### 10.3 Server surface the two depend on (mine, G3)
`bodyMd/descriptionMd/contentMd` fields (6.1); viewer text with placeholders (4); `POST /v1/markdown/convert` (7.6); `references/resolve` with RECORD/FILE (10.1); `excerpt` field on list endpoints; `GET …` revision/ETag per viewer (4.6). Until G3 the client team can code against `derive.json` plus a mock of these.

---
## 11. Open points for the lead (answer list)
- **I1** tickets/chat inventories pending (non-blocking).
- **I2** bare URLs in old plain text: leave as autolinks (proposed) or escape (strict M3).
- **I3** UX when a saved-over-stale edit loses old placeholders (ui).
- **I4** length of the MCP/`richtext` compat window (proposed: v0.6 accepts, v0.7 removes; condition = 14 days without use).
- **I5** is 0008 still unreleased? (assumed yes) → DDL appended there.
- **I6** keep counting `/w/<ws>/docs?doc=` links as PFI-095 back-references (proposed yes) given M6 "plain links stay plain".
- **I7** webhook markdown with `penfii:ticket|doc` links: reject (proposed) vs allow.
- **I8** Yjs removal: PFI-103 as planned; the preflight assert in 7.2 is mine in step 2. `DocPage.liveEditing`: removed from the contract at the same time (always false for web users).
- **I9** `doc_view.rs`/`doc_blocks_edit` stub window (one minor, proposed).
- Dependencies: only workflow adds server crates (M9); I expect **none** for step 2 (pulldown-cmark 0.13, hmac/sha2 already in the workspace — to be verified).

## 12. Gate G1 acceptance checklist (for the lead)
1 Reference grammar and neutral labels (2.2) · 2 Escaping/old text (2.3) · 3 Files (3) · 4 Placeholders/tokens/edit rules (4) · 5 Write contract (5) · 6 Versioning and compat boundary (6) · 7 Migration and converter signature (7) · 8 Derived (8) · 9 Fixtures location/format (9) · 10 Interfaces (10).
