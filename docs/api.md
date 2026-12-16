# Using the API

This page tells an integration developer where the API is described and what a first request needs. It is an entry point, not a reference: the reference is the OpenAPI description, and nothing here repeats it.

Penfii is at v0.5.4, an early release. **The HTTP API can change between 0.x releases** and there is no compatibility guarantee; read the [changelog](../CHANGELOG.md) before you upgrade a client. See [Known limitations](known-limitations.md#stability).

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

A request that changes something has to carry two more things: the header `X-Penfii-Client: 1` on every `POST`, `PUT`, `PATCH` and `DELETE` (a request without it is refused with `403` and the code `csrf`; the OpenAPI file declares it on only some operations, but the server requires it on all of them except incoming webhooks, `/mcp` and the OAuth token, revoke and registration endpoints), and, where the operation lists it as a required parameter, an `Idempotency-Key` header with a fresh value for each new change. Reads need neither. A missing key is refused with `400 validation`. Use a new key for each new change, and send the same key again only to retry that same request.

A change may also carry `X-Penfii-Write-Id`: a value of your own (1 to 64 letters, digits and `-`; the web app sends a random UUID with each change). The Project socket (`/v1/ws/projects/{id}`) repeats it as `writeId` on the frames of the change that request caused, but only on the frames it sends to sockets opened with the same session as the request. A client that reads what it shows again after its own change can tell the echo of that change from somebody else's and leave alone what it has just read. Every other socket (another person, another session of the same person) gets those frames without `writeId`, as for a change made without the header; a mark reused from another session therefore never reaches the session that first sent it. Any other value is ignored, and a request without a session cookie carries no mark. MCP tools send none: an MCP client has no Project socket.

A caller acts as that person and sees only what they may see. A thing the person may not see answers `404`, not `403`.

## Errors

A failed request answers with a JSON body of at least `{"code": "...", "message": "..."}`. Branch on `code`, which is stable enough to test for, and show `message` only to developers. Some answers add fields (`version_conflict` carries the current revision or version, for example); the operation's responses in the OpenAPI file say which.

| Status | Code | Meaning |
|---|---|---|
| `401` | `unauthenticated` | No session, an expired session, or a wrong email or password at login |
| `403` | `csrf` | A change was sent without `X-Penfii-Client: 1` |
| `503` | `db_unavailable` | The database was briefly unavailable; the server does not retry for you, so try again |
| `503` | `storage_unavailable` | A file you may read could not be fetched from the object storage right now (`retryAfterSeconds` says when to try again). An unknown or unreadable file is `404`. If the file is readable but its stored object is missing, the API returns `500`. A failure after the first bytes ends the download early |

Other statuses and codes (`400 validation`, `404`, `409` conflicts and the like) are listed per operation.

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

`<id>` is a UUID. The label is never trusted: on every write the server replaces the label of a well-formed user, Ticket, Doc or record link by its neutral label (`@`, `#`, `doc`, `record`) and lower-cases its id. This is the only rewrite; a text without such links comes back byte for byte (no trimming, no newline or Unicode normalisation; CRLF stays). The reader resolves titles and names with its own permissions, through [`POST /v1/workspaces/{id}/references/resolve`](#resolving-references). Plain `@name` text is never a mention, and an ordinary `https://` link, even to a page of Penfii, is just a link.

A `penfii:` address that is not well formed (an unknown kind, an extra segment, a query, a bad id), and a picture whose address is not a file, are refused with `422 reference_invalid` (`index` is the position of the link in the text, `reason` is `malformed` or `image_not_file`). Inside code nothing is checked. A text that names a Ticket, Doc or record the writer cannot read is refused with `422 reference_forbidden`.

### Hidden references

A reference the reader may not read is never sent. A read returns `[restricted](penfii:restricted/<token>)` in its place (a hidden file too, without its name), and every other part of the text is as stored. The token is opaque and valid only for this object, this revision and this reader. When the reader edits the text:

- Keep the placeholder where the reference should stay. The server puts the stored link back. Delete it and the reference is deleted. Move it and the reference moves. You cannot copy it: a repeated placeholder is refused.
- Send the revision the text came from: `expectedRevision` for a Ticket, `expectedRevisionNo` for a Doc page, `expectedVersion` for a message, and for a comment (a comment edit may leave it out only while the text holds no placeholder). A stale revision is `409 version_conflict` and is answered first; read the object again and redo the edit. A placeholder that was not issued for this object, revision and reader, or that was forged, is `422 restricted_token_invalid`. It is also refused on a create, where nothing was ever issued.
- An ETag on a read is the SHA-256 of the text sent to that reader (not of the stored text), and the response is `Cache-Control: private, no-cache`.

A Doc comment, a message, a search excerpt and every other output treat hidden references the same way.

**Restoring a Doc Version** (`POST /v1/docs/{id}/versions/{versionNo}/restore` with `{"expectedRevisionNo": n}`, MCP `doc_version_restore`, the web History's Restore) is one server operation, not a read plus a save by the client. The Version's own stored text becomes a new revision of the page: references the restorer can read stay links, references they cannot read (hidden, or gone) are kept exactly as stored and are never shown or counted, and nothing is dropped. The answer is the page as a save answers it, with fresh placeholders for the new revision, plus `restoredVersionNo` and `keptVersionNo` (the Version made from the saved page first, because no Version held it; `null` when one did). Rights and conflicts are those of a save and are decided at the time of the restore: no read right is `404`, no edit right `403`, a stale `expectedRevisionNo` `409 version_conflict`, an unknown Version `404`. A Version equal to the saved page changes nothing. Versions are never changed; the restore adds a `doc.version_restored` audit entry (numbers only), updates the reference rows, search and live pages like a save, and does not notify anyone (page bodies create no mentions). A file the Version names that the restorer cannot read, and that the page does not already carry, keeps its link in the text but gets no new attachment row, so the restore opens no new read path.

### Files

A file link is accepted only when the file is usable by the object: it is attached to it already, or it is listed in the same request's `fileIds` (Tickets, comments, messages), or for a Doc page it is attached to the page (`POST /v1/docs/{id}/files`) or kept by a Version of it. A file that is not usable, or that the writer cannot see, is `422 file_unusable` (`index` names the link). The answer does not say whether the file exists. Nothing is dropped silently. A Ticket comment edit (`PATCH /v1/tickets/{id}/comments/{commentId}`) may also send `fileIds`: the editor's own finished uploads that nothing holds yet are added to the comment, and its own files stay without being named; a file attached anywhere else is `409 file_attached`, and a refused edit binds nothing. The viewer picks image, video, audio or download from the file's kind.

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
| `409` | `version_conflict` | The revision you edited from is not current (`currentRevision`, or `currentVersion` for a comment; for a message `version` and the current `bodyMd`) |
| `422` | `body_too_large` | Over the limit (`limitBytes`) |
| `422` | `body_empty` | A comment or message with no text and no files (a description or a page may be empty) |
| `422` | `body_invalid_character` | The text contains U+0000 (NUL); other control characters are kept |
| `422` | `reference_invalid` | A malformed `penfii:` link (`index`, `reason`) |
| `422` | `reference_forbidden` | A Ticket, Doc or record the writer cannot read |
| `422` | `file_unusable` | A file link the object may not use (`index`) |
| `422` | `restricted_token_invalid` | A placeholder that was not issued, was repeated, or came with no stored text |

### Converting a local draft

`POST /v1/markdown/convert` turns the saved JSON of an older draft into Markdown without storing or resolving anything. Send `{"from": "doc_v1" | "richtext_v1", "value": <the saved JSON object>, "context": "document" | "conversation"}`; `context` is optional (`document` for `doc_v1`, `conversation` for `richtext_v1`) and decides how line breaks are written. The answer is `{"markdown": "...", "losses": [{"kind": "...", "count": 1}]}`; `losses` counts what Markdown cannot say (text colour, underline, alignment, and the like). It needs a session and the `X-Penfii-Client` header; a body over 1 MiB, invalid JSON or a document that is not of that shape is `400`; one person may call it 30 times a minute, beyond that it is `429`. It is a pure conversion: ids are copied, not looked up.

### Resolving references

`POST /v1/workspaces/{id}/references/resolve` takes `{"items": [{"kind": "TICKET" | "DOC" | "RECORD" | "USER" | "FILE", "id": "<uuid>"}]}` (at most 100) and returns one entry per item with `available`. Only what the caller may read has details: a Ticket or Doc has `title`, `context`, `projectId` and `archived`; a person has `title`; a file has `title` (its name), `filename`, `fileKind` (`image`, `video`, `audio` or `file`), `mime` and `byteSize`. An unreadable or missing item is `available: false` without saying which. A legacy `RECORD` is always unavailable.

### Webhooks

An incoming webhook sends `{"text": "...", "format": "plain" | "markdown"}`; `format` may be left out. Plain text is stored escaped so that it shows literally: it can neither format nor mention nor link. With `markdown` the text is stored as sent and checked like any other message, with these limits: a webhook author mentions nobody (a `penfii:user` link stays in the text and notifies nobody), and a post that names a Ticket, Doc or record (`reference_forbidden`) or a file (`file_unusable`) is refused whole, as is a malformed link (`reference_invalid`) or a placeholder (`restricted_token_invalid`), all with `422`. Blank text, text with NUL, a text over `PENFII_MESSAGE_BODY_MAX_BYTES` once stored, an unknown key or a `format` other than the two is `400 validation`. `X-Penfii-Delivery` works as before. See [Incoming webhooks](configuration.md#incoming-webhooks).

## Copying a Ticket

`POST /v1/tickets/{id}/commands/copy` takes `targetProjectId`, an optional `title`, `include` (what to carry besides title and text) and an optional `statusId`: the state the copy ends in, which must be a state of the target Project's workflow. Without it the copy starts in the initial state. With it the copy is created in the initial state and moved on by the transition a person would make, so the workflow's rules apply: a path that does not exist or may not be used (`403 transition_not_allowed`, `403 transition_forbidden`) or one that asks for input (`422 transition_input_required`) refuses the whole copy, and nothing is created. A state of another workflow is `400 validation`. The same `Idempotency-Key` with another `statusId` is `409 idempotency_conflict`.

## Other ways in

- **MCP.** AI clients that speak the Model Context Protocol connect to `PENFII_PUBLIC_URL/mcp` with OAuth and PKCE, on behalf of a person who approves them in the browser. MCP is off by default. Turn it on and set its policy as described in [the MCP gateway](self-hosting.md#the-mcp-gateway-optional) and [MCP gateway settings](configuration.md#mcp-gateway). The [README](../README.md#connect-an-ai-client-with-mcp) says what the gateway does.
- **Incoming webhooks.** A channel manager can create a webhook that posts text (plain, or Markdown when the body asks for it; see [Markdown](#webhooks)) into one channel without a session, using a secret in the path or a signature. See [Incoming webhooks](configuration.md#incoming-webhooks).
- **Changing the API itself.** Contributors who add or change a route follow [Changing the API](development.md#changing-the-api), which also covers the client's copy of the description.
