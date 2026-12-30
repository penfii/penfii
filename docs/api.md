# Using the API

This page tells an integration developer where the API is described and what a first request needs. It is an entry point, not a reference: the reference is the OpenAPI description, and nothing here repeats it.

Penfii is at v0.9.0, an early release. **The HTTP API can change between 0.x releases** and there is no compatibility guarantee; read the [changelog](../CHANGELOG.md) before you upgrade a client. See [Known limitations](known-limitations.md#stability).

## Where the API is described

[`server/api/openapi.json`](../server/api/openapi.json) lists every route with its parameters, request and response bodies and error answers. It is maintained by hand, and a server test fails when a route and the file disagree, so it is the source to trust (see [Changing the API](development.md#changing-the-api)). Penfii does not serve an interactive viewer; open the file in any OpenAPI viewer or import it into a client generator. Its `servers` entry is `http://localhost:8080`, the address of the [Compose install](self-hosting.md); use your own `PENFII_PUBLIC_URL` origin instead.

## Signing in

The API has one authentication scheme: a session cookie, `penfii_session`, that a person's sign-in sets. There is no API key. `POST /v1/session/login` with `{"email": "...", "password": "..."}` answers `200` with the person and sets the cookie; send the cookie back on later requests. For an account with two-step verification on, a right password without a code answers `401` with `"code": "mfa_required"`; send the same request again with `"code": "<authenticator or recovery code>"`. Add `"keepSignedIn": true` to ask for a long session (it ends 30 days after sign-in at the latest and after 7 days without activity, unless the operator changed that; the cookie's `Max-Age` says how long, and `GET /v1/auth/providers` has `longSession` with `enabled` and the two limits); without it, or when the operator has the feature off, the session is the ordinary one. `POST /v1/auth/{provider}/start` takes `keepSignedIn` in the same way for `"intent": "login"`, and `GET /v1/me/sessions` marks a long session with `longLived` and its `absoluteExpiresAt`. See [Long sessions](configuration.md#long-sessions).

Set `PENFII_URL` to your Penfii origin first (for example `PENFII_URL=http://localhost:8080`).

```sh
curl -c cookies.txt -X POST "$PENFII_URL/v1/session/login" \
  -H 'X-Penfii-Client: 1' -H 'Content-Type: application/json' \
  -d '{"email": "you@example.com", "password": "..."}'

curl -b cookies.txt "$PENFII_URL/v1/workspaces"
```

A request that changes something has to carry two more things: the header `X-Penfii-Client: 1` on every `POST`, `PUT`, `PATCH` and `DELETE` (a request without it is refused with `403` and the code `csrf`; the OpenAPI file declares it on only some operations, but the server requires it on all of them except incoming webhooks, `/mcp` and the OAuth token, revoke and registration endpoints), and, where the operation lists it as a required parameter, an `Idempotency-Key` header with a fresh value for each new change. Reads need neither. A missing key is refused with `400 validation`. Use a new key for each new change, and send the same key again only to retry that same request. A key is remembered for **at least 7 days** (`PENFII_IDEMPOTENCY_RETENTION_DAYS` can lengthen it). If what the first request made or returned has since been erased for good, the retry answers `404 not_found` and runs nothing. After that the same key is a new request and runs again: a create or a message is made a second time, and a write that carries `expectedRevision` or `expectedVersion` answers `409 version_conflict`; the same key with another body runs too, instead of `409 idempotency_conflict`.

A change may also carry `X-Penfii-Write-Id`: a value of your own (1 to 64 letters, digits and `-`; the web app sends a random UUID with each change). The Project socket (`/v1/ws/projects/{id}`) repeats it as `writeId` on the frames of the change that request caused, but only on the frames it sends to sockets opened with the same session as the request. A client that reads what it shows again after its own change can tell the echo of that change from somebody else's and leave alone what it has just read. Every other socket (another person, another session of the same person) gets those frames without `writeId`, as for a change made without the header; a mark reused from another session therefore never reaches the session that first sent it. Any other value is ignored, and a request without a session cookie carries no mark. MCP tools send none: an MCP client has no Project socket.

A caller acts as that person and sees only what they may see. A thing the person may not see answers `404`, not `403`.

## Writing a client that keeps working

A later release can add a field to a response, a value to an `enum` of a response and a new `type` of socket frame. Ignore fields and frame types you do not know, and handle a value you do not know as "something else" instead of failing. A schema in `openapi.json` marked `x-penfii-free-form` has a shape that depends on data (an action's parameters, what an audit action recorded): read only the keys you know.

## Errors

A failed request answers with a JSON body of at least `{"code": "...", "message": "..."}`. Branch on `code`, which is stable enough to test for, and show `message` only to developers. Some answers add fields (`version_conflict` carries the current revision or version, for example); the operation's responses in the OpenAPI file say which.

| Status | Code | Meaning |
|---|---|---|
| `401` | `unauthenticated` | No session, an expired session, or a wrong email or password at login |
| `403` | `csrf` | A change was sent without `X-Penfii-Client: 1` |
| `429` | `rate_limited` | Too many sign-in or other counted attempts, or too many requests of one person at once: 8 are served and the others wait ([Configuration](configuration.md), `PENFII_HTTP_USER_CONCURRENCY`). Every `429` carries `Retry-After`; wait that long before sending again |
| `507` | `storage_full` | The object storage or the database has no room. Nothing was saved and the server does not retry; tell an administrator |
| `503` | `db_unavailable` | The database was briefly unavailable; the server does not retry for you, so try again |
| `503` | `storage_unavailable` | A file could not be stored, or one you may read could not be fetched, because the object storage does not answer right now (`retryAfterSeconds` says when to try again). An unknown or unreadable file is `404`. If the file is readable but its stored object is missing, the API returns `500`. A failure after the first bytes ends the download early |

Other statuses and codes (`400 validation`, `404`, `409` conflicts and the like) are listed per operation. A path or query parameter that does not fit (an id that is not a UUID, a required parameter left out) is `400 validation` on every route, and the message names the parameter.

**Unknown fields are refused.** A JSON write of a signed-in person (session cookie, under `/v1`) that names a field the route does not know, at the top of the body or in an object inside it, is `400 validation`, the message names the field and nothing is written. Each request schema in the OpenAPI file says `additionalProperties: false` where this holds. A script that sent extra fields, which used to be dropped silently, now gets the error. Maps keyed by your own values are outside this rule: `inputs` of a status change or a rule run refuses a name that was not asked for; `inputs` of a template, `statusMap`, `typeMap`, `labelMap` and `external` take any key (one that matches nothing does nothing, `external` is stored as sent); an Automation rule definition is stored as a draft as sent and checked when it is published. Still lenient: the routes used before signing in (login, password reset, e-mail confirmation, invitations, starting an external sign-in), OAuth and client registration, and query strings.

**Answers may grow.** An answer declares every field it may carry in the OpenAPI file, and leaves the object open: a later version may add a field, or a new value to a list of values (`enum`). A client ignores a field it does not know and treats an unknown value as a value of its own, not as one of those it knows.

**Who sees e-mail addresses.** Penfii tells the people of a Workspace apart by their e-mail address, so every active member may read the address of every other member where people are listed: `GET /v1/workspaces/{id}/people` (former members too), the members of a Team, the directory search (which also finds a person by address) and an organization's details, and with them everything in the web app that shows people (the person card, the Team filters, mentions, choosing someone for a direct message or a recovery). The list of members (`GET /v1/workspaces/{id}/members`: join date, deactivation), invitations and the audit log, which carry addresses as well, are for Workspace owners and admins (the audit log also for a security auditor), and the preview of an invitation shows its address to whoever holds the link. Other answers (Tickets, Docs, messages, avatars), Web Push and mail to other people carry no one's address; a test calls every read route as an ordinary member and fails when another answer starts to.

## Markdown

Every text that people write (a Ticket's description, comments, chat messages, Doc pages, their versions and templates) is a **Markdown string** in UTF-8. The server stores exactly the text it is sent and sends it back, with one exception (see [References](#references)). The text is never stored as a JSON document.

### Fields

| Text | Field | Where |
|---|---|---|
| Ticket description | `descriptionMd` | `POST /v1/projects/{id}/tickets`, `PATCH /v1/tickets/{id}`, `GET /v1/tickets/{id}` and the other routes that return a Ticket |
| Ticket comment | `bodyMd` | `POST /v1/tickets/{id}/comments`, `PATCH /v1/tickets/{id}/comments/{commentId}` and comment lists |
| Doc page | `contentMd` | `POST /v1/workspaces/{id}/docs`, `GET /v1/docs/{id}`, `PUT /v1/docs/{id}/content`, `GET /v1/docs/{id}/versions/{versionNo}`, `GET /v1/workspaces/{id}/doc-templates/{templateId}` |
| Doc comment | `bodyMd` | `POST /v1/docs/{id}/comments`, `PATCH /v1/docs/{id}/comments/{commentId}` and comment lists |
| Message, thread reply, edit and version history | `bodyMd` | `POST /v1/conversations/{id}/messages`, `PATCH /v1/messages/{id}`, `GET /v1/messages/{id}/history` and message lists |

**Links to people, work and files are `penfii:` links.** A link to a Record always fails closed: a write that names `penfii:record/<id>` is refused with `422 reference_forbidden` (Records are not readable through this API yet), and a stored legacy Record link comes back to the person only as a `penfii:restricted/…` placeholder that can be sent back unchanged. An autolink such as `<penfii:ticket/…>` is not a reference and is refused with `422 reference_invalid`; write `[#](penfii:ticket/…)`.

**Short fields are Markdown too** (PFI-106). The field names did not change; their text is Markdown, stored as sent, after the same write contract (no NUL, well-formed `penfii:` links, `422 body_invalid_character` or `reference_invalid`). A line break is allowed in each. The limits count characters, markup included:

| Text | Field | Limit |
|---|---|---|
| Sprint goal | `goal` (`POST /v1/projects/{id}/sprints`, `PATCH /v1/sprints/{id}`) | 500 |
| Milestone description | `description` (`POST /v1/projects/{id}/milestones`, `PATCH /v1/milestones/{id}`) | 500 |
| Team description | `description` (Team create and update) | 2000 |
| Channel description | `description` (channel create and update) | 2000 |
| Reason of a status change | `reason` (`POST /v1/tickets/{id}/commands/change-status`; the activity entry's `data.reason`) | 500 |

A client that sent plain text to one of these routes now sends Markdown: `*` and `_` and a leading `#` format, so escape them (or write the Markdown you mean). Text stored before the release was written as its escaped form once by `admin-cli migrate` (a recorded one-time step), so it still shows as typed. The status entry's `reason` is returned as Markdown; one-line places (notifications, webhooks, feeds) carry no reason text.

The OpenAPI file lists the exact request and response schemas.

**The old field names are gone.** A request that still sends `body`, `description` or `content` as a JSON document is refused with `400 content_field_renamed` and nothing is stored:

```json
{"code": "content_field_renamed", "field": "description",
 "message": "the field `description` is now `descriptionMd` and holds a Markdown string",
 "hint": "send `descriptionMd` as a Markdown string; see docs/api.md#markdown"}
```

A client that read the old fields must read the new ones; there is no response that carries both.

### Syntax and line breaks

The text is CommonMark with the GFM extensions people expect: headings, emphasis, strikethrough, inline code and fenced code (a `mermaid` fence is drawn as a diagram), quotes, nested bullet, numbered and task lists, tables, rules, links and images of files. Raw HTML is never markup: it is shown as the characters that were written. A link is followed only when it is `https`, `http`, `mailto`, a path of the app or a `penfii:` link; anything else is shown as text. A `:shortcode:` is drawn as an emoji by the viewer and is never rewritten in storage. Nothing inside a code span or a fence is ever a reference, a mention or a file.

A single newline is a space in a Doc page, and a line break everywhere else:

| Area | Single newline |
|---|---|
| Doc pages, versions, templates | a space (a blank line starts a paragraph; end a line with two spaces or a backslash for a break) |
| Ticket descriptions, comments, Doc comments, chat | a line break |

The area decides, not the text, and the choice is not stored.

### References

People, Tickets, Docs and files are written as Markdown links whose address is `penfii:<kind>/<id>`:

| Meaning | Written as | Notifies |
|---|---|---|
| a person (mention) | `[@](penfii:user/<id>)` | yes, when it is new in the saved text |
| a Ticket | `[#](penfii:ticket/<id>)` | no |
| a Doc | `[doc](penfii:doc/<id>)` | no |
| a legacy database record | `[record](penfii:record/<id>)` | no |
| a file or picture | `[name](penfii:file/<id>)`, `![name](penfii:file/<id>)` | no |
| something the reader may not see | `[restricted](penfii:restricted/<token>)` | no |

A mention notifies in a message, a Doc comment and a Ticket comment (also the comment given with a status change), not in a Ticket description or a Doc body. In a Ticket comment a mention of someone who is not an active member is kept in the text and notifies nobody. Its Inbox item's `link` is the Ticket's with a `commentId`.

`<id>` is a UUID. The label is never trusted: on every write the server replaces the label of a well-formed user, Ticket, Doc or record link by its neutral label (`@`, `#`, `doc`, `record`) and lower-cases its id. This is the only rewrite; a text without such links comes back byte for byte (no trimming, no newline or Unicode normalisation; CRLF stays). The reader resolves titles and names with its own permissions, through [`POST /v1/workspaces/{id}/references/resolve`](#resolving-references). Plain `@name` text is never a mention, and an ordinary `https://` link, even to a page of Penfii, is just a link.

A `penfii:` address that is not well formed (an unknown kind, an extra segment, a query, a bad id), and a picture whose address is not a file, are refused with `422 reference_invalid` (`index` is the position of the link in the text, `reason` is `malformed` or `image_not_file`). Inside code nothing is checked. A text that names a Ticket, Doc or record the writer cannot read is refused with `422 reference_forbidden`.

### Hidden references

A reference the reader may not read is never sent. A read returns `[restricted](penfii:restricted/<token>)` in its place (a hidden file too, without its name), and every other part of the text is as stored. The token is opaque and valid only for this object, this revision and this reader. When the reader edits the text:

- Keep the placeholder where the reference should stay. The server puts the stored link back. Delete it and the reference is deleted. Move it and the reference moves. You cannot copy it: a repeated placeholder is refused.
- Send the revision the text came from: `expectedRevision` for a Ticket, `expectedRevisionNo` for a Doc page, `expectedVersion` for a message, and for a comment (a comment edit may leave it out only while the text holds no placeholder). A stale revision is `409 version_conflict` and is answered first; read the object again and redo the edit. A placeholder that was not issued for this object, revision and reader, or that was forged, is `422 restricted_token_invalid`. It is also refused on a create, where nothing was ever issued.
- An ETag on a read is the SHA-256 of the text sent to that reader (not of the stored text), and the response is `Cache-Control: private, no-cache`.

A Doc comment, a message, a search excerpt and every other output treat hidden references the same way.

**Restoring a Doc Version** (`POST /v1/docs/{id}/versions/{versionNo}/restore` with `{"expectedRevisionNo": n}`, MCP `doc_version_restore`, the web History's Restore) is one server operation, not a read plus a save by the client. The Version's own stored text becomes a new revision of the page: references the restorer can read stay links, references they cannot read (hidden, or gone) are kept exactly as stored and are never shown or counted, and nothing is dropped. The answer is the page as a save answers it, with fresh placeholders for the new revision, plus `restoredVersionNo` and `keptVersionNo` (the Version made from the saved page first, because no Version held it; `null` when one did). Rights and conflicts are those of a save and are decided at the time of the restore: no read right is `404`, no edit right `403`, a stale `expectedRevisionNo` `409 version_conflict`, an unknown Version `404`. A Version equal to the saved page changes nothing. A Version says how it came to be in `origin` (`manual`: someone chose Create Version; `beforeRestore`: the Version a restore made from the page it replaced); Versions made before this was recorded have no `origin` at all. Versions are never changed; the restore adds a `doc.version_restored` audit entry (numbers only), updates the reference rows, search and live pages like a save, and does not notify anyone (page bodies create no mentions). A file the Version names that the restorer cannot read, and that the page does not already carry, keeps its link in the text but gets no new attachment row, so the restore opens no new read path.

**Automatic Doc records** are what saves replaced, kept without anybody asking; they are not Versions. A change of the saved title or text first keeps the state it replaces when another writer had written it (a person, and the AI app they used, are one writer; the web app is no app) or when that writer's run of saves began ten minutes ago or more. Blank text is not kept, nor a title and text that a Version or the newest record already holds. A record is taken in the transaction of the change, so a refused save leaves none. A moved page keeps its records; a copy of a page has none.

| REST | MCP | |
|---|---|---|
| `GET /v1/docs/{id}/records?before=&limit=` | `doc_record_list` | `items` (newest first), `nextBefore`, `recordedSince`, `retentionDays` (0: for ever) |
| `GET /v1/docs/{id}/records/{recordId}` | `doc_record_get` | one record with `contentMd`, its hidden references as placeholders |
| `POST /v1/docs/{id}/records/{recordId}/restore` `{"expectedRevisionNo": n}` | `doc_record_restore` | as restoring a Version; answers `restoredRecordId` and `keptVersionNo` |
| `DELETE /v1/docs/{id}/records/{recordId}` | `doc_record_delete` | a manager of the page; `204` |

Only who may **edit** the page reads or restores its records: a reader gets `403` before any record is looked for, someone who cannot read the page `404`, and a page in the trash or in an archived Project gives none. A deleted or expired record is `404`. An item holds `id`, `title`, `sourceRevisionNo`, `writtenBy`, `writtenByName`, `writtenVia`, `writtenAt`, `replacedBy`, `replacedByName`, `replacedVia`, `replacedAt` and `reason` (`writer`, `interval` or `title`). A file a record names stays while the record does and is readable through it by the page's editors only. Deleting a record removes its title, text and the files only it held, and writes `doc.record_deleted` to the audit log (ids, times and the app); the same text in other records, Versions and backups stays. How long records are kept: [Operations](operations.md#automatic-doc-records).

### Files

A file link is accepted only when the file is usable by the object: it is attached to it already, or it is listed in the same request's `fileIds` (Tickets, comments, messages), or for a Doc page it is attached to the page (`POST /v1/docs/{id}/files`) or kept by a Version or an automatic record of it. A file that is not usable, or that the writer cannot see, is `422 file_unusable` (`index` names the link). The answer does not say whether the file exists. Nothing is dropped silently. A Ticket comment edit (`PATCH /v1/tickets/{id}/comments/{commentId}`) may also send `fileIds`: the editor's own finished uploads that nothing holds yet are added to the comment, and its own files stay without being named; a file attached anywhere else is `409 file_attached`, and a refused edit binds nothing. The viewer picks image, video, audio or download from the file's kind.

### Limits and errors

Limits count the UTF-8 bytes of the stored text.

| Text | Limit |
|---|---|
| message | `PENFII_MESSAGE_BODY_MAX_BYTES` (required setting) |
| Ticket description and Ticket comment | 512 KiB |
| Doc page | `PENFII_DOC_MAX_CONTENT_BYTES` (4 MiB by default) |

| Status | Code | Meaning |
|---|---|---|
| `400` | `content_field_renamed` | An old field name was sent |
| `413` | `body_too_large` | The request body as a whole is over what the route reads (`limitBytes`): three times `PENFII_DOC_MAX_CONTENT_BYTES` plus 64 KiB where a page's or template's text is sent, 1 MiB for Markdown conversion and `/mcp`, 2 MiB elsewhere |
| `409` | `version_conflict` | The revision you edited from is not current (`currentRevision`, or `currentVersion` for a comment; for a message `version` and the current `bodyMd`) |
| `422` | `body_too_large` | Over the limit (`limitBytes`) |
| `422` | `body_empty` | A comment or message with no text and no files (a description or a page may be empty) |
| `422` | `body_invalid_character` | The text contains U+0000 (NUL); other control characters are kept (this code is for Markdown fields only; see below) |
| `422` | `reference_invalid` | A malformed `penfii:` link (`index`, `reason`) |
| `422` | `reference_forbidden` | A Ticket, Doc or record the writer cannot read |
| `422` | `file_unusable` | A file link the object may not use (`index`) |
| `422` | `restricted_token_invalid` | A placeholder that was not issued, was repeated, or came with no stored text |

**A NUL character in a field that is not Markdown.** A value that is not a Markdown body (the name of a label, a workflow state or a Team, the title or address of a pin, a time zone) is refused with `400 validation`, and MCP answers `invalid_arguments`, not `body_invalid_character`. Nothing is stored. The two codes are separate on purpose: the Markdown check runs on the text before anything is written, while any other text value is refused by the database when it cannot store it (SQLSTATE 22021, or 22P05 inside a value stored as JSON, which stays as the safety net for every column), and the server turns that refusal into the validation answer. Only U+0000 is refused in either kind; other control characters are kept.

### Converting a local draft

`POST /v1/markdown/convert` turns the saved JSON of an older draft into Markdown without storing or resolving anything. Send `{"from": "doc_v1" | "richtext_v1", "value": <the saved JSON object>, "context": "document" | "conversation"}`; `context` is optional (`document` for `doc_v1`, `conversation` for `richtext_v1`) and decides how line breaks are written. The answer is `{"markdown": "...", "losses": [{"kind": "...", "count": 1}]}`; `losses` counts what Markdown cannot say (text colour, underline, alignment, and the like). It needs a session and the `X-Penfii-Client` header; a body over 1 MiB, invalid JSON or a document that is not of that shape is `400`; one person may call it 30 times a minute, beyond that it is `429`. It is a pure conversion: ids are copied, not looked up.

### Resolving references

`POST /v1/workspaces/{id}/references/resolve` takes `{"items": [{"kind": "TICKET" | "DOC" | "RECORD" | "USER" | "FILE", "id": "<uuid>"}]}` (at most 100) and returns one entry per item with `available`. Only what the caller may read has details: a Ticket or Doc has `title`, `context`, `projectId` and `archived`; a person has `title`; a file has `title` (its name), `filename`, `fileKind` (`image`, `video`, `audio` or `file`), `mime` and `byteSize`. An unreadable or missing item is `available: false` without saying which. A legacy `RECORD` is always unavailable.

**Archiving and the trash of Projects and channels.** `POST /v1/projects/{id}/commands/{command}` and `POST /v1/channels/{id}/commands/{command}` take `archive`, `unarchive`, `trash` or `restore-from-trash` (an optional body `{"expectedState": "ACTIVE" | "ARCHIVED" | "TRASHED"}` and an optional `Idempotency-Key`) and answer the new lifecycle `{kind, id, archivedAt, archivedBy, trashedAt, trashedBy}`. A Project is run by its admins; a channel by its manager, its Project's admin, or for a public Workspace-wide channel a Workspace owner or admin. Archived means read-only: every write to the Project answers `409 project_archived` (a channel: `409 channel_read_only` with a `reason`, see below). A Doc of the Project is read-only too: saving, renaming, moving, sharing, Versions, files and trashing answer `403 forbidden` to the people who could do them before, comments, restoring from the trash, erasing, and making or sharing a page into the Project answer `409 project_archived` (in a Project in the trash, comments answer `409 project_trashed`), while reads, links and search with `includeArchived=true` keep working. The two marks are independent: a trash restore returns to what it was (live or archived). A Project or channel in the trash is `404` to everyone but the people who may restore it, who find it with `GET /v1/workspaces/{id}/space-trash` (names, who and when, never content) and read a link's state with `GET /v1/projects/{id}/lifecycle` and `GET /v1/channels/{id}/lifecycle`. A channel of a Project in the trash is `404` on its own; the people who may restore the Project get the Project's state from the channel's link (`lifecycle.kind` is `PROJECT`, `canRestore` and `trashed` are the Project's, nothing of the channel), and everyone else `404`. **Permanent deletion of a Project or channel in the trash (web only).** `GET /v1/projects/{id}/purge-impact` and `GET /v1/channels/{id}/purge-impact` answer, for a Project or channel in the trash that the person may restore, `{kind, id, name, ticketPrefix, trashedAt, canPurge, refusal, counts, restricted, reauthWindowSeconds, recentlyAuthenticated}`: `counts` covers only what the person may read, `restricted` names (by kind, never counted) what they cannot read and that goes too, `refusal` says why `canPurge` is false (`workspace_admin_required`, `channel_manager_required`, `has_bound_tickets`). `POST /v1/projects/{id}/purge` and `POST /v1/channels/{id}/purge` take `{"confirmName": "...", "expectedTrashedAt": "..."}` (a channel's name with or without `#`) and an optional `Idempotency-Key`, and answer `{kind, id, name, ticketPrefix, counts, purgedAt}`. They need both roles (a Project: its admin and a Workspace owner or admin; a channel: its manager and a Workspace owner or admin) and a session with a recent sign-in (`403 reauth_required`, like every `RecentActor` route). The command route has no `purge`, and MCP has no tool for it (`project_lifecycle` answers `web_only`; `workspace_web_only` names Settings > Workspace > Archive & trash). The deletion is one transaction: a failure changes nothing. It removes the Project's channels, Tickets (with their revisions, comments, attachments, mirrors and dependencies), Sprints, Milestones, labels, workflow, views, rules and Docs scoped to the Project alone, with their messages and files; it keeps Docs shared more widely (detached from the Project), Tickets moved to other Projects, files that something else still names and the audit log, and the ticket prefix is retired for good (`409 ticket_prefix_taken` for any new Project). A private channel that still has Tickets made in it cannot be deleted (`409 channel_has_bound_tickets`), because those Tickets would become readable by the whole Project. Other answers: `409 project_not_trashed` / `channel_not_trashed`, `409 confirm_name_mismatch`, `409 state_changed` (restored and trashed again since `expectedTrashedAt`), `404` for anyone who may not restore it. **Automatic clean-up.** `GET` and `PUT /v1/workspaces/{id}/trash-settings` read and change `{spaceCleanupEnabled, spaceCleanupDays}` (off by default, 1 to 3650 days, 30 when turned on; only a Workspace owner or admin may save; every member reads it). A save carries `expectedVersion` (`409 version_conflict`), and turning it on or shortening the period when items are already past it needs `confirmEligible: true` (`409 cleanup_would_delete` with `{projects, channels}` otherwise). The reply also carries the server's own Ticket retention (`ticketRetentionDays`, read-only) and the last run. The system job needs no recent sign-in (the saved setting is the approval), is audited without an actor (`automatic: true` with the period), and leaves a Project or channel alone while a restore holds it or its private channel still has Tickets.
**`channel_read_only` reasons.** The answer is `{"code":"channel_read_only","message":...,"reason":"project"|"team"|"channel"}`, in lowercase. `reason` names the one place to lift first: `project` (the channel's Project is archived), `team` (its Team is archived) or `channel` (the channel itself is archived). It is checked in that order, so a channel that is archived inside an archived Project says `project`; lifting that one may reveal the next. The same answer comes from posting, editing, deleting and reacting to messages, and from an incoming webhook that posts. **What the flags say.** For an archived Project `canEdit` (on `projects[]` of `GET /v1/workspaces/{id}/space`, `GET /v1/projects/{id}/board`, the schedule, a Ticket's dependencies and the scope Projects) and `canManageWorkflow` (and `canManage` of `GET /v1/projects/{id}/workflow`) are `false` for everyone, whatever their role, and so for MCP (`board_get`); `canManage` stays `true` for the Project's admins, who can still unarchive it and name people. **Favorites.** `PUT /v1/workspaces/{id}/favorites` for an archived Project answers `409 project_archived`, and for an archived channel `409 channel_read_only` (the person must be able to read it; a place they cannot see, an unknown id and anything in the trash stay `404`). **Search.** Each result carries `archived` (`true` for a hit that is an archived Project or channel, or a Ticket, page, view or message inside one); such results are returned only with `includeArchived=true`, and files carry no mark. Asking for a state it is already in is `409` (`project_already_archived`, `project_not_archived`, `project_already_trashed`, `project_not_trashed`, `project_trashed`, and the same for `channel_`), a stale `expectedState` is `409 state_changed`. These commands delete nothing; permanent deletion is the separate, web-only route below. Each command writes an audit entry (`project.archived`, `unarchived`, `trashed`, `restored`, and `channel.*`).

### Webhooks

An incoming webhook sends `{"text": "...", "format": "plain" | "markdown"}`; `format` may be left out. Plain text is stored escaped so that it shows literally: it can neither format nor mention nor link. With `markdown` the text is stored as sent and checked like any other message, with these limits: a webhook author mentions nobody (a `penfii:user` link stays in the text and notifies nobody), and a post that names a Ticket, Doc or record (`reference_forbidden`) or a file (`file_unusable`) is refused whole, as is a malformed link (`reference_invalid`) or a placeholder (`restricted_token_invalid`), all with `422`. Blank text, text with NUL, a text over `PENFII_MESSAGE_BODY_MAX_BYTES` once stored, an unknown key or a `format` other than the two is `400 validation`. `X-Penfii-Delivery` works as before. See [Incoming webhooks](configuration.md#incoming-webhooks).

## Copying a Ticket

`POST /v1/tickets/{id}/commands/copy` takes `targetProjectId`, an optional `title`, `include` (what to carry besides title and text) and an optional `statusId`: the state the copy ends in, which must be a state of the target Project's workflow. Without it the copy starts in the initial state. With it the copy is created in the initial state and moved on by the transition a person would make, so the workflow's rules apply: a path that does not exist or may not be used (`403 transition_not_allowed`, `403 transition_forbidden`) or one that asks for input (`422 transition_input_required`) refuses the whole copy, and nothing is created. A state of another workflow is `400 validation`. The same `Idempotency-Key` with another `statusId` is `409 idempotency_conflict`.

## A Ticket's history

`GET /v1/tickets/{id}/revisions` lists the saved revisions, newest first; numbers can have gaps, so the revision before one is the next row of the list. `GET /v1/tickets/{id}/revisions/{n}` answers what changed, what differs from the Ticket now and which fields can be put back; with `?include=snapshot` (MCP `ticket_revision_get` with `include: "snapshot"`) it also carries the fields and the description as that revision stored them, as the caller may read them. A parent the caller cannot read is `{"hidden": true}`; a state, type or label of a Project the caller cannot read (the Ticket moved since) has its name and no `id`. Comments, attachments, dependencies, Sprints and Milestones are not stored in a revision.

`POST /v1/tickets/{id}/commands/restore` (`ticket_restore_revision`) puts the named `fields` back as a new revision. Its answer is the Ticket with `restore: {applied, skipped: [{field, reason}]}` (`applied` are the fields that changed; one that was equal already is in neither list): an estimate in another unit than the Project's now is skipped and the rest goes on; any other field that cannot be put back refuses the whole call with `409 restore_not_applicable`. The replay of a request answered by an earlier release has no `restore`.

## The access version

To a session cookie, `GET /v1/me` also answers `sessionId`, the web session that asks. `POST /v1/session/logout` takes an optional body `{"sessionId": "..."}`: it then ends the cookie's session only if it is that one (still live or already revoked), and otherwise answers `204` without touching the cookie, so that a sign-out sent late cannot end a newer sign-in. Ending a session, by a sign-out or from anywhere else, also removes the Web Push subscriptions it registered; a session that only expires keeps them.

An invitation's `emailStatus` is `PENDING` when the mail server had not answered in time; read the invitation list for the result.

`GET /v1/me` returns the person and `accessVersion`, and the first frame of the user socket (`/v1/ws/user`) is `{"v":1,"type":"user.ready","accessVersion":"..."}`. The version is a digest of what decides who may read or write in every Workspace the person belongs to: roles and memberships of the Workspace, Teams, groups, channels and DMs, the grants and Teams of a Project, the archive of a Project, Team or channel, a channel's visibility, Project, Team and invitation switch (not its name, description or topic; likewise not the name of a Team or group), a Ticket's Project, channel or trash state, the participants and visibility of a Doc, and the account's disabled state. Every Workspace has a counter that goes up by one when a transaction that made such a change commits (one step however many rows it changed, none for a change that was rolled back), and the version is computed from the counters of the person's Workspaces, so a change of another Workspace does not move it. It is opaque and is only compared for equality: the same value at `/v1/me` and at `user.ready` means nothing that decides what the person may read changed between the two. On `user.ready` the web app reads its access-dependent lists again (the Space, Tickets, Docs, My Work, favorites, search) only when the values differ or the frame carries none; the version is read from the database, so it is right behind several instances as well. A change to someone's access also ends their sockets, as before.

**Language of e-mail and push (PFI-358).** `GET /v1/me` (and MCP `me_get`) also answers `notificationLocale`, the language e-mail and push are written in: the account's `locale`, or the server's default while the person chose none. `PUT /v1/me/locale` with `{"locale": "ko-KR" | "en-US"}` (MCP: `locale` of `me_update_profile`) saves that one value and answers `{locale, notificationLocale}`; the web app's screen language is each browser's own and the account's value does not change it. Push notifications already queued keep their language, and an invitation to a person without an account is in the server's default. `POST /v1/automation/templates/{id}/create` (and `automation_rule_create` with `templateId`) takes an optional `locale` for the texts the new rule writes; without it they are English. With an idempotency key, the same key with another `locale` is another request (`409 idempotency_conflict`) when it changes what would be made.

**Positions.** `GET /v1/projects/{id}/board` (and the MCP tool `board_get`) says the `changeSeq` its cards show: the changes after that number are all the ones the answer does not have. The hello of a Project or conversation socket says the last `changeSeq` the client has (`afterChangeSeq`). A position the feed does not have, below the oldest change that can still be listed or above the newest one, is answered with `project.resync_required` or `resync_required`: read again and go on from the number in it. In a conversation `0` means "I have nothing" and starts at the oldest kept change; `GET /v1/conversations/{id}/changes` follows the same rules.

**Heartbeats.** Every open socket checks its session every 15 seconds, the first time after a random part of that, and sends a frame: `{"v":1,"type":"user.heartbeat","accessVersion":"...","heartbeatSec":15}` on the user socket, `{"v":1,"type":"heartbeat","heartbeatSec":15}` on the Project, Doc and conversation sockets. `user.ready`, `project.ready` and `doc.ready` carry `heartbeatSec` too. A client that was told the period may take a connection with no frame for twice that and 5 seconds as dead and open it again. `accessVersion` is left out when the server could not read it in time, which says nothing about access. When a heartbeat's version differs from the last one the client acted on, the web app reads what is on screen and depends on access again, after up to 5 seconds (a hidden tab only marks it out of date). That is how changes that end no socket arrive: a Ticket trashed, restored or moved, a change made by `admin-cli` or by another instance. At a heartbeat the Project socket also looks for Ticket changes it was not told of and sends them as ordinary `project.ticket.change` frames, or one `project.resync_required` with `changeSeq` when they can no longer be listed; a frame's `changeSeq` can therefore be lower than one that came before it. Clients ignore frame types they do not know.

**Unread counts.** The user socket sends `{"v":1,"type":"unread.changed","workspaceId":"...","conversationIds":[...]}` when messages came to conversations the person counts, one frame for each Workspace, at most about once a second. When the server cannot say which conversations changed, a single frame carries neither field, and the client counts everything again.

**Lists that changed.** The user socket also sends `{"v":1,"type":"work.changed","workspaceId":"..."}` when a Ticket in the person's work lists changed and `{"v":1,"type":"docs.changed","workspaceId":"..."}` when the Doc tree they see changed, at most about once a second for each. They name no Ticket or Doc: the client reads its lists again.

A new kind of change that decides who may see something and is not one of the rows above (a new column, such as a trash state) has to call `platform::permission_change_gate` (or `platform::access_changed`) in its transaction; the migration 0009 triggers do it for the rows that the permission gate of migration 0008 already watches and for the Doc access list.

## Quiet hours

In `dnd.schedule` of the notification preferences, a `start` equal to `end` is accepted and is never in effect.

## Audit log

`GET /v1/workspaces/{id}/audit` (MCP `audit_list`; Workspace owners, admins and security auditors) lists what people changed, newest first. `action` filters by one code, or by a prefix when it ends in a dot (`team.`). Every entry is written in the transaction of the change it describes, so a change that is refused or rolled back leaves none, and a retry of the same keyed request leaves one. An entry made through MCP also names the client and the call (`data.via`, `grantId`, `clientPk`, `mcpCallId`). Entries hold ids and the names of the fields that changed, never free text such as a Ticket body, a pinned address or a title.

Among the changes recorded are these, with the code of each: a workflow state created, changed or deleted (`workflow_state.created`, `workflow_state.updated`, `workflow_state.deleted`), a label created (`label.created`), a Project pin added or removed (`pin.added`, `pin.removed`), a Project's work calendar saved (`calendar.updated`), its estimate unit changed (`project.estimate_unit_changed`), a Project or a Team created (`project.created`, `team.created`) and the Workspace's name or time zone changed (`workspace.updated`). The workflow, label, pin, calendar and estimate-unit entries name the Project as their target; the state, label or pin is in `data`. Changing the estimate unit to the unit it already has writes nothing.

## Ticket templates

A Project keeps up to 50 **Ticket templates** (PFI-150): a name (1 to 80 characters, unique in the Project ignoring case), an optional one-line `summary` (up to 200), and the values a new Ticket starts with: `title`, `descriptionMd`, `typeId`, `priority`, `assigneeId`, `labelIds` and `estimate` (a Task's only). A template never carries a state, requester, due date, schedule, channel, parent or kind. At most one template is the `isDefault` one.

- `GET /v1/projects/{id}/ticket-templates` and `GET /v1/ticket-templates/{id}` need the right to create Tickets in the Project (a Project editor or admin); anyone else gets `404`, a viewer's list `403`. Each template carries `unavailable`: what cannot be used today (`type_unavailable`, `assignee_unavailable`, `labels_unavailable`, `label_group_single` with the group name, `estimate_unavailable`), computed for the reader. The saved values are not changed by it.
- `POST /v1/projects/{id}/ticket-templates` (with `Idempotency-Key`), `PATCH /v1/ticket-templates/{id}` (with `expectedVersion`) and `DELETE /v1/ticket-templates/{id}?expectedVersion=n` need a Project admin. A stale version is `409 version_conflict` with `currentVersion`; a name already used is `409 ticket_template_name_taken`; the 51st template is `422 ticket_template_limit`. A write is checked like creating a Ticket (types, labels, assignee and estimate of the Project, the single-choice rule of label groups, `descriptionMd` with the Markdown write contract). Restricted references in the description are refused and file links keep only their text, as for a Doc template.
- In an archived Project the templates stay readable; creating, changing or deleting one is `409 project_archived` (the database guard of the Project's tables covers `ticket_templates`).
- A template is **not applied by the server**: creating a Ticket never reads one, and a Ticket keeps no link to the template it was started from. A client reads the template and sends an ordinary create.

## Doc trash

`DELETE /v1/docs/{id}` (MCP `doc_delete`) moves a Doc page, and the pages below it that the person may manage, to the trash (`204`). It erases nothing and nothing in the trash is removed automatically (`purgeAt` is always `null`). A page below it that the person may not manage stays live and moves up to where the deleted page was. `GET /v1/docs/{id}/delete-preview` says what a delete would do (`descendants`, `movesUp`; only pages the person can read are counted).

A page in the trash:

- is left out of the tree, search, recent lists, mention and link pickers, and of the Doc home;
- is read with `GET /v1/docs/{id}` by the people who could read it before and only by them (everyone else gets `404`): `rights.edit` is `false`, and a `trash` block says `trashedAt`, `trashedBy`, `canRestore`, `canPurge`, `restoreBlocked` (`project_archived`, `project_trashed` or `null`), `restorePages`, `restoreTo` (where a restore goes, or `null` when the person has to choose, or may not see it) and `needsPlace`. Its Versions (`/versions`) stay readable; Version restore, comments, saves, renames, moves, sharing and participant changes answer `409 doc_in_trash` to a person who may read the page and `404` to anyone else;
- resolves in `POST /v1/workspaces/{id}/references/resolve` with `"trashed": true`, only for a person who may read it there; to everyone else it is `available: false`, as for a deleted page.

`GET /v1/workspaces/{id}/docs/trash` (query `projectId`, `cursor`, `limit`, MCP `doc_trash_list`) lists, newest first, one row for each delete that the person may read: `id`, `title`, `projectId`, `trashedAt`, `trashedBy`, `pages` (the pages that went with it), `canRestore`, `canPurge`, `purgeAt`. A person with no right on a page is not told about it. **Restore** is for a manager of the page: `POST /v1/docs/{id}/restore` with no body puts it back under its old parent (or at the top where it was) when that place is live and the person may add pages there, together with the pages of the same delete that are still in the trash, hang below it and that the person may manage; pages another delete moved stay. Otherwise nothing changes and the answer is `409 restore_place_required` (it never says what became of the old place), or `409 no_restore_place` when the person has no place to offer. `GET /v1/docs/{id}/restore-places?q=` lists the places (`top`, `items`), and `{"parentId": <id or null>}` restores to one of them. `409 project_archived` while its Project is archived, `409 project_trashed` while it is in the trash (erasing for good and its preview answer the same, and the page's `canPurge` is `false`), `409 not_trashed` when it is already back, `404` when it was erased, `403` for a reader who is not a manager. MCP: `doc_restore_places` and `doc_restore`.

**Erasing for good** is web-only: `GET /v1/docs/{id}/purge-preview` says what goes and what stays, and `POST /v1/docs/{id}/purge` (managers only, `403 reauth_required` unless the sign-in is recent) erases the page's text, Versions, comments, collaboration state and list entries, and retires the files that nothing else names; an original shared with another page, a file a Ticket, message or other page still holds, every other page (also the trashed pages below it) and the audit entry stay. A marker row remains for the foreign keys; the page can no longer be read, restored or erased again (`404`).

## Sharing a Doc

Who may open a Doc page is its visibility and scope (`PUT /v1/docs/{id}/visibility`) and its participant list (`PUT /v1/docs/{id}/participants`, the whole list). `PUT /v1/docs/{id}/access` changes both in one transaction, all of it or nothing, and answers `204` without a body.

**A change that gives anyone more access needs what you read.** "More" is any person getting read, edit or manage rights they did not have. It is judged by the effect, not by the shape of the list: taking a `VIEWER` row off a page shared with the Workspace gives that person editing back. A wider visibility, another Project or Team, and dropping a Team are more as well; naming a Team inside the same Project is not.

| Route | What you read, in the request | From |
|---|---|---|
| `visibility` | `expected: {visibility, scopeProjectId, scopeTeamId}` | `GET /v1/docs/{id}` |
| `participants` | `expectedParticipants: [{userId, role}]` (any order) | `GET /v1/docs/{id}/participants` |
| `access` | `expected: {visibility, scopeProjectId, scopeTeamId, participants}`, always required | both |

- What is asked for is already so: success, and nothing happens (a retry after a lost answer is safe).
- What you read is no longer current: `409 version_conflict`, nothing changes. Read again, and decide again.
- A change that only takes access away needs no read, so revoking always works. A change that gives more without it is `409 version_conflict`.

## Settings: saying what you read

Seven settings writes take the values the caller had read, so that a change somebody else made since is not overwritten. All are optional; without them the write behaves as it did before.

| Write | Field |
|---|---|
| `PATCH /v1/workspaces/{id}` | `expected: {name?, timeZone?}` |
| `PATCH /v1/workspaces/{id}/teams/{team_id}` | `expected: {name?, description?}` |
| `PATCH /v1/channels/{id}` | `expected: {name?, description?}` |
| `PATCH /v1/workspaces/{id}/departments/{department_id}` | `expected: {name?, parentId?}` |
| `PUT /v1/projects/{id}/grants/{user_id}` | `expectedRole` |
| `PUT /v1/workspaces/{id}/teams/{team_id}/members/{user_id}` | `expectedRole` |
| `PUT /v1/projects/{id}/teams/{team_id}/participation` | `expectedRole` (the participation role; `null`: none) |

A field named there that is neither the stored value nor the one asked for is `409 version_conflict`: nothing is written and nothing is recorded. So a request sent again after its answer was lost succeeds. `null` means "there was none" (no description, a top-level department, no role). `PATCH` of a department without `parentId` moves it to the top level, as `null` does. The MCP tools of the same names take the same fields.

## Workflow state names

Creating a state, or renaming one, to the name of another live state of the same Project is `409 state_name_taken`, over REST and MCP. Names are compared ignoring case and surrounding spaces; a deleted state's name is free. States that already share a name stay as they are and can be edited in every other way, and a state may change the case of its own name.

## Label groups

A label belongs to at most one **label group** (PFI-169). A group has a name (1 to 50 characters, unique in the Project ignoring case), a position, and a `selection`: `MULTIPLE` (any number of its labels on a Ticket) or `SINGLE` (at most one). A Project has up to 50 groups. Labels carry `groupId` in `GET /v1/projects/{id}/labels` and on a Ticket's `labels`.

- `GET /v1/projects/{id}/label-groups` is open to everyone who takes part in the Project. `POST /v1/projects/{id}/label-groups` (with `Idempotency-Key`), `PATCH /v1/label-groups/{id}` (`expectedVersion`; `name`, `selection`, `position`), `DELETE /v1/label-groups/{id}?expectedVersion=n` and `POST /v1/labels/{id}/commands/move` (`{"groupId": id | null}`) need the right to manage labels (a Project editor or admin). Deleting a group leaves its labels in no group.
- In an archived Project the groups stay readable; creating, changing, deleting one or moving a label into or out of one is `409 project_archived`.
- A `SINGLE` group is enforced on every write that sets labels (create, update, transitions, automation): two labels of one such group is `422 label_group_single` with `groupId`, `groupName` and `labelIds`, and nothing changes. A bulk **add** of one label of the group replaces the one the Ticket has; a bulk add of two of the group in one request is refused whole.
- Changing a group to `SINGLE`, or moving a label into one, is refused with `409 label_group_conflict` while a live Ticket (not archived or trashed) would hold two of its labels. `conflicts` lists the Tickets the caller may open and edit (`ticketId`, `key`, `title`, `labelIds`); `blocked` is `true` when there are others the caller cannot open, which are neither named nor counted. Settle the Tickets with ordinary updates (each with its revision) and repeat the request.

## Label groups in saved Views

A Project View's `definition` (PFI-169) takes two additive fields; Views saved without them mean what they always did, and a response for such a View does not carry them.

- `filter.labelSets`: up to 50 grouped label conditions `{"labelIds": [...], "includeNone": groupId?}`. A Ticket matches a set when it has any of its `labelIds` or, with `includeNone`, none of that Label group's labels. Every set has to hold, and the flat `filter.labelIds` (any of) is one more condition next to them. The ids are stored as sent (repeats removed), so moving a label to another group later does not change what the View means; `includeNone` only names the group the "no value" choice is about. A set with neither a label nor `includeNone` is `400`; the labels and groups must belong to the View's Project, and a Team or Workspace View takes none.
- `group: "LABEL_GROUP"` with `labelGroupId`: group by one Label group (Project Views only; the two go together). A `BOARD` layout takes only a `SINGLE` group.
- **A deleted Label group** does not edit the stored Views; they are read the way the web app shows them. A View grouped by the missing group comes back with the default grouping (`STATUS`, no `labelGroupId`) and a `missingLabelGroupId` next to `definition` (the field is absent otherwise); a `labelSets` entry whose `includeNone` group is gone loses that choice, and an entry left with no label is dropped (the field goes when none is left). Sending a View back as it was read is accepted and stores that form; a definition written by hand that names a deleted group is `400`. A rename that sends no definition stores the form it is read in.

## Adding existing Tickets as children

`GET /v1/tickets/{id}/child-candidates?q=&limit=` (MCP `ticket_child_candidates`; PFI-168) lists, for an Epic or a Task you may edit, the existing Tickets that can be added to it now: Tasks of the Project under an Epic, Subtasks of the same channel under a Task; never archived or trashed Tickets, the Ticket itself or its present children. Without `q` the most recently updated come first; `q` matches part of a key or title; `limit` is 1 to 20 (default 20) and `hasMore` says there are more. Each item has `currentParent` when adding it moves it from another parent (a parent the caller cannot open is not named and its children are not offered), `statusName` and `statusCategory`, and `sprintChange` (`from`, `to`) for a Subtask that would change Sprint with its new Task. Adding is the ordinary `PATCH /v1/tickets/{id}` with `parentId` and `expectedRevision`, which checks the same rules again, so a candidate may still be refused if something changed in between. In an archived Project the list is `409 project_archived`, like every write to it.

## Other ways in

- **MCP.** AI clients that speak the Model Context Protocol connect to `PENFII_PUBLIC_URL/mcp` with OAuth and PKCE, on behalf of a person who approves them in the browser. MCP is off by default. Turn it on and set its policy as described in [the MCP gateway](self-hosting.md#the-mcp-gateway-optional) and [MCP gateway settings](configuration.md#mcp-gateway). The [README](../README.md#connect-an-ai-client-with-mcp) says what the gateway does.
- **Incoming webhooks.** A channel manager can create a webhook that posts text (plain, or Markdown when the body asks for it; see [Markdown](#webhooks)) into one channel without a session, using a secret in the path or a signature. See [Incoming webhooks](configuration.md#incoming-webhooks).
- **Changing the API itself.** Contributors who add or change a route follow [Changing the API](development.md#changing-the-api), which also covers the client's copy of the description.
