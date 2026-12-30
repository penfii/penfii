# MCP tools

What an AI client can do in Penfii through the [MCP gateway](self-hosting.md#the-mcp-gateway-optional).
Every tool acts as the person who approved the client, runs the same `core` code as the web app, and
is checked three times on every call: the OAuth scope the person granted, the Workspace MCP policy,
and the person's own permission on the resource. Listing a tool is not permission to run it (see
[Discovery and permission](#discovery-and-permission)).
The table is generated from the code (`cargo test -p penfii-mcp print_tool_table -- --ignored
--nocapture`) and a test fails when it is out of date.

## Scopes

A scope is `<area>:<intent>`. `manage` includes `write`, `write` includes `read`; `delete` includes
nothing. Approving the default request grants reading only; every scope that changes data is ticked by
the person on the consent screen, and the high-risk ones (`project:manage`, `doc:delete`) also need a
recent sign-in at that moment. A new scope needs a new consent; the old grant is replaced by it.

The consent screen shows only what the app asked for, in two groups that can be ticked as a whole or one
by one (viewing, ticked at first; creating, editing and settings, not ticked) and the high-risk scopes
apart, one by one. It says what a choice includes (`ticket:write` asked for alone still reads Tickets) and
counts only what is ticked. A person who is not signed in signs in first and comes back to the same
request; the choice is made once. When a high-risk scope needs a recent sign-in, the password is asked in
place and the same choice is sent again once; a sign-in with an external provider leaves the page, and
coming back shows the choice again (same request, person and app, within 15 minutes, and only after the
server recorded the new sign-in) for the person to allow. The same holds after signing in again because
the session ended. Nothing is sent without the person selecting Allow or Deny. A decision whose answer
was lost is not guessed: if the request is still open the page offers to send it again, otherwise it says
the result is unknown and to check the app. Denying never ends a connection the app already has. To
connect another account, the person ends the request, signs in with that account and starts again from
the app.

### Discovery and permission

`tools/list` shows every tool the Workspace policy allows in at least one Workspace the person can
reach, **whatever scopes the connection has**: a client can only ask for a permission it knows a tool
needs. Each tool says what it needs in `securitySchemes` (at the top of its descriptor and in
`_meta`). What the policy blocks (by default the destructive and administrative tools) is not listed.

Calling a tool the connection lacks a scope for does nothing and answers `403` with
`insufficient_scope` in `WWW-Authenticate` and in the result's `_meta["mcp/www_authenticate"]`:
`scope` names everything the call is missing, then what the connection has, so one new consent is
enough, and `error_description` says what is missing. Scope, policy, Workspace membership and the
person's own permission are checked on every call, listed or not.

| Scope | Covers |
|---|---|
| `workspace:read` / `workspace:write` | Workspaces, Teams and Departments (read); creating a Workspace, changing its name and time zone |
| `member:read` / `member:write` | People and invitations (read); inviting people **as MEMBER** |
| `team:write` | Teams, departments and their members |
| `search:read` | Search (each kind also needs the scope of its content: tickets, docs, conversations, files, views, people) |
| `ticket:read` / `ticket:write` | Tickets, comments, revisions, trash and archive |
| `project:read` / `project:write` / `project:manage` | Project data; settings, workflow states, labels, pins, calendar; Project roles and Team links, deleting workflow states |
| `doc:read` / `doc:write` / `doc:delete` | Docs, comments, versions, templates; deleting Docs |
| `conversation:read` / `conversation:write` | Channels, DMs, messages, threads, reactions, read state |
| `file:read` / `file:write` | File details and small downloads; small uploads, attachments |
| `plan:read` / `plan:write` | Boards, views, schedules, sprints, milestones, dependencies, reports |
| `personal:read` / `personal:write` | Inbox, Later, favorites, drafts, subscriptions, notification settings, own profile |
| `admin:read` | Audit log, webhook list, trash/archive/recovery lists |

**E-mail addresses.** With `member:read` an app sees what the person sees: `member_directory` (former members too), `member_search`, `team_members` and `search` (kind `person`) give the e-mail address of other members, to every member; `member_list` and `invitation_list` are for Workspace owners and admins, `audit_list` for them and a security auditor. No other tool answers with another person's address. See [API](api.md) for the web app and REST.

## Writing text: `{format, value}`

Send an object with `format` and `value` in `description` (tickets), `body` (messages and comments), or
`content` (Docs).

```json
{"description": {"format": "markdown", "value": "## Goal\n- first\n- **second**"}}
{"body": {"format": "plain", "value": "# kept literally"}}
{"content": {"format": "markdown", "value": "# Plan\n\nNext steps"}}
```

| `format` | `value` | Behavior |
|---|---|---|
| `markdown` | String | Stores Markdown source, preserving whitespace and line endings. The server normalizes internal reference labels and IDs. |
| `plain` | String | Escapes Markdown punctuation so the text displays literally. A newline in a Doc becomes a hard break. |

Send the wrapper for every text field. A bare string, bare legacy object or the retired top-level
`markdown` argument of `doc_create` returns `content_format_required` with a migration hint.
Both wrapper keys are required and `value` must be present with the correct type.
`{"format": "richtext", ...}`, accepted with the warning `richtext_deprecated` during v0.6, is refused from
v0.7.0 on with `content_format_removed` and the same hint; nothing is written. Convert such a text to Markdown first.

**Short fields** (`sprint_create`/`sprint_update` `goal`, `milestone_create`/`milestone_update` `description`, `team_create`/`team_update` `description`, `channel_create`/`channel_update` `description`, and `reason` of `ticket_change_status` and `ticket_move`) take either the wrapper above or, as before, a bare string. A bare string here is plain text and is escaped, so it shows as typed; send `{"format": "markdown", "value": "..."}` for Markdown. `null` clears a field that can be cleared. Limits (characters, markup included): goal 500, milestone description 500, Team and channel description 2000, reason 500. These fields are read back as Markdown.

Read tools put viewer Markdown in `description`, `body` or `content` with `format: "markdown"` and `contentVersion: 2`. Hidden references appear as opaque placeholders.

Limits: a value of `description` and `body` of a Ticket or Doc comment is at most 20,000 bytes of UTF-8 as stored (`body_too_large`). A message and a message draft take the size the Web takes, `PENFII_MESSAGE_BODY_MAX_BYTES` (65,536 by default), so a message written in either can be edited in the other. Doc `content` is at most 200,000 characters and the page limit `PENFII_DOC_MAX_CONTENT_BYTES`. A NUL character is `body_invalid_character` in a Markdown field and `invalid_arguments` in any other text value (a name, a pin title or address, a time zone; HTTP answers `400 validation` for those, see [Markdown in the API](api.md#markdown)), and nothing is stored in either case; a malformed `penfii:` link is `reference_invalid`; a Ticket, Doc or record you cannot read is `reference_forbidden`; a file you cannot use is `file_unusable`; a placeholder that was not issued is `restricted_token_invalid`; a blank comment or message without files is `body_empty` (see [Markdown in the API](api.md#markdown), which lists the same codes). The tool answer carries `warnings` (`richtext_deprecated`) and `losses` when a legacy `richtext` input was converted.

**Argument checks.** Before a tool runs, the gateway checks the arguments against the `inputSchema` the tool lists: every `required` argument is present, each argument has the JSON type, `enum` value and UUID form the schema names, nested objects and list items are checked the same way, and an argument the schema does not list is refused where the schema says `additionalProperties: false` (all tools do, at the top level). A failed check is `invalid_arguments` with the field path (`participants is required`, `` `carryToSprintId` must be a UUID ``) and nothing is written. Lengths and ranges are checked by the same code as on the Web, not here. The scope is checked first, then the shape of the arguments, then membership, policy and what the person may read, so an argument error never tells you anything about a resource you cannot see: a hidden and a missing id are refused alike. A required argument sent as `null` is refused. For an optional one it depends on the tool. In a tool that has an argument whose schema allows `null`, `null` means *clear this field* (`ticket_update` `assigneeId`, `priority`, `dueOn`, `parentId`; `doc_move` `parentId`; `me_update_profile` fields): there `null` is accepted only for those arguments, and `null` for any other optional argument is refused as `invalid_arguments` ("leave out an argument you do not use"), so a client that fills every optional field with `null` fails loudly instead of clearing the assignee, priority or due date by accident. In a tool with no such argument, an optional argument sent as `null` counts as absent. The description of every tool of the first kind says so and names the arguments that clear. A retired input is left out of the check and nothing else: the rest of the call is checked as before. The gateway's limit of 120 calls a minute for each grant counts refused calls too. A body that repeats a JSON key is refused as on every HTTP route (`-32700`). The retired inputs listed above (`markdown` on the text tools, `representation` of `doc_get`, `role` of `invitation_create`) and the retired `doc_blocks_edit` keep their own answers with a hint.

Internal references use Markdown links such as `[@](penfii:user/<userId>)` and
`[doc](penfii:doc/<docId>)`. In code, those sequences are literal text. To add a file link, see
[Markdown in a Doc](#markdown-in-a-doc).

## Risk classes and the Workspace policy

The risk class describes what an action does, not who may run it. **Read** changes nothing (reading a
channel or the Inbox never marks anything read). **Write** is ordinary collaboration and routine
management, even when only an admin may do it (creating Projects, Teams, departments, MEMBER
invitations, sprints). **Administrative** is sensitive organisation or security administration (Project
roles, Team links, making a private channel public). **Destructive** cannot be undone (deleting a
Doc, a Ticket or Doc comment, a workflow state, an attachment, an upload). The standard Workspace policy allows Read and Write
and turns the other two off; a Workspace owner or admin changes this in the web app (it needs a recent
sign-in). `workspace_mcp_policy` shows the current setting.

## Automation

The `automation_*` tools manage the same rules as the web app: list and read them, make a draft (from a template
or a definition), edit it with `expectedDraftRevision`, validate it, preview it on one ticket, activate it with the
`scopeHash` that validation returned, deactivate it, enable a disabled rule again, approve a suspended rule again (`automation_rule_reapproval_get` shows
the scope and its `scopeHash`, `automation_rule_reapprove` approves that scope), run a manual rule, and read or retry
its runs. A rule acts as the logical Penfii Automation actor with the approver's permissions inside the approved
scope. Besides the above, `automation_rule_duplicate` copies a rule's draft, `automation_rule_versions` and
`automation_rule_version_restore` read the published versions and put one back as the draft, `automation_manual_rules`
lists the manual rules a person may run on a Project, `automation_owner_candidates` finds who can own a rule, and
`automation_rule_delete` (Destructive: off in the standard policy) deletes one. A rule is made with the same fields as in the web app: `description` and `ownerUserId` (default: you; an
active member who may manage the rule) also with a template, and `scopeKind` `WORKSPACE` (no `projectId`, Workspace
owner or admin, not from a template) for a rule over several Projects; `automation_rule_update` hands a rule to another
owner. `automation_rule_preview` takes the web app's `exampleEvent` (`field`, `before`, `after`) to judge a rule that
triggers on a change, and `automation_rule_runs` filters by `from` and `to` as the history screen does; `state` `PROBLEMS` (also on `automation_workspace_runs`) stands for every result that needs action (FAILED, PARTIAL, BLOCKED_PERMISSION, BLOCKED_WORKFLOW, BLOCKED_MAPPING, BLOCKED_LOOP), and `recentProblems.since` is the `from` that lists exactly the counted runs. Activating,
enabling and re-approving are Administrative tools: they need `project:manage` and a Workspace
policy that allows administrative tools, and each is refused (`scope_changed`) when the scope differs from the one
whose hash you pass.

## What MCP never does

These stay in the web app; a client's tool approval, an OAuth consent or a `*:manage` scope does not
replace the recent sign-in the web app asks for. `workspace_web_only` lists them with the place in the
web app.

- Account security: password, e-mail, MFA and recovery codes, linked sign-ins, sessions, account recovery, OAuth approval, and the list of connected apps and MCP grants with their revocation (`/me/oauth-grants`). One rule covers them: account security is web-only, so a connection cannot enumerate, widen or remove the access of any connection, its own included.
- Browser or device registration for Web Push.
- Making someone OWNER or ADMIN, taking those roles away, inviting with those roles (also guarded by a recent sign-in in the web app).
- Removing a member by force, disabling or enabling an account.
- Recovering a Project, Doc or Channel without a manager.
- Deleting a Ticket permanently (trash and restore work).
- Creating or rotating a Channel webhook (the answer carries the secret). Revoking one is `webhook_revoke`: a Destructive tool, which the standard policy turns off.
- Changing the Workspace MCP policy.

Every route of the HTTP API that has no tool says why in `server/crates/mcp/coverage/*.tsv`, and the reason starts
with the category a reviewer can check: `KEEP-security` (account security and the actions above: a recent
sign-in or a secret is involved), `KEEP-technical` (the route moves bytes or registers a browser or device, and a
tool already reaches the same data another way) or `KEEP-ui` (it only serves how the web app lays a screen out, for
example `ticket-field-settings`, which decides which Ticket fields the detail screen shows and in what order and
changes no data a tool returns; a hidden field is still in every Ticket the API and MCP return). A route with
none of the three reasons has a tool.

`invitation_create` and `invitation_reissue` return the invitation id, e-mail, role, expiry, a mail
status (`SENT`, `FAILED`, `NOT_CONFIGURED`, or `PENDING` while the mail server has not answered; `invitation_list` then shows the result) and `inviteLink`, the link to hand to the invited person. The link
starts with the Workspace's configured service address (`PENFII_PUBLIC_URL`), not with the address the MCP
client is connected through, and it is in those answers only: `invitation_list` never shows it, so a lost
or leaked link is replaced with `invitation_reissue` (the old link stops working). Without a usable
service address (not set, localhost, plain HTTP) the invitation is still created, `inviteLink` is absent,
`linkProblem` says why and no mail is sent: an operator sets `PENFII_PUBLIC_URL`, then the invitation is
re-issued. Inviting an address that already has a valid invitation fails with `invitation_open` and does
not replace its link. Pass `idempotencyKey` to retry safely: a retry returns the invitation again without
a link (`linkProblem` is `link_not_recoverable`) and never voids the first link, so keep the first answer.
Penfii cannot control what an MCP client keeps of an answer (its conversation history or logs); the answer
is a secret for the invited person, and re-issuing is the remedy when it may have leaked. Inviting as
OWNER or ADMIN, and re-issuing such an invitation, stay web-only.

## Markdown in a Doc

Doc bodies store Markdown source. Use `![alt](penfii:file/<fileId>)` for media and
`[name](penfii:file/<fileId>)` for a file link. On creation the caller must be able to use each file.
For an edit, attach the file to the page with `doc_file_attach` first. A file the caller cannot use
fails the whole write. Web rendering preserves GFM tables and displays external image links without
fetching them. Copying a Doc into a template replaces its attachment links with their labels. To keep restricted references when editing a Doc comment, send the comment’s `version` as `expectedVersion`.

## Reading and saving a Doc with less text

`doc_get` returns the caller's Markdown under `content` with `format: "markdown"` and
`contentVersion: 2`. Use `representation: "metadata"` to get the title, revision, permissions and
placement without the body. Requests for `richtext` or `block` return `representation_removed`
with a hint to use Markdown.

To replace a page, send `doc_save` the `revisionNo` as `expectedRevision` and wrap the new
Markdown as `content: {"format": "markdown", "value": "..."}`. Hidden references appear as opaque
placeholders. Keep whole placeholders for references you want to preserve. An empty Markdown value
empties the page.

Both `doc_create` and `doc_save` accept `response: "summary"`. The answer includes `id`, `title`,
`revisionNo`, `changed`, and `warnings`. A create with an idempotency key also returns
`createdRevisionNo`. A save sets `changed` when it advances the revision.

### Editing part of a Doc

Read with `doc_get`, then pass its `revisionNo` and up to 50 edits to `doc_text_edit`.
Each edit operates on the result of the previous one.

```json
{
  "docId": "<docId>",
  "expectedRevision": 7,
  "edits": [
    {"op": "replace", "find": "Draft", "with": "Reviewed"},
    {"op": "insert_after", "find": "Reviewed", "text": " by the team"}
  ]
}
```

- `replace`, `insert_before` and `insert_after` use a nonempty, literal `find`. Use `occurrence`
  to select a match by its 1-based position. A missing match gives `edit_no_match`. Multiple matches
  without an occurrence give `edit_ambiguous`, with the count in `details.matches`.
- `replace_range` takes `start`, `end` and `with`. Offsets are zero-based UTF-8 bytes at
  character boundaries and the end is exclusive. An invalid range gives `edit_bad_range`.
- A partial change inside a restricted placeholder gives `edit_touches_restricted`. A whole
  placeholder can be moved or removed. Any failed edit or save leaves the entire page unchanged.
- On `version_conflict`, read the current page and recalculate the edits against its revision.

The result contains `revisionNo`, the SHA-256 `contentHash` of the saved viewer Markdown, and
`changed` ranges with `start` and `end` in the edited draft before server reference substitution.
The legacy `doc_blocks_edit` remains in v0.6 and returns `tool_replaced` with a migration hint.


## Same work as the web app (field parity)

MCP and the web API are two ways to the same work. These fields were missing from MCP and are now arguments of
the tools, with the rights, limits and errors of the web routes (nothing is checked twice or skipped):

| Tool | Argument | Behavior |
|---|---|---|
| `doc_update` | `fullWidth` | Changes the layout only: the revision, the versions and the last edited time stay as they were. |
| `doc_comment_create`, `ticket_comment` | `fileIds` | Attaches files the connected person uploaded and that are not attached elsewhere; another person's file or an attached one is refused and nothing is written. |
| `ticket_create` | `originMessageId` | Links the Ticket to a chat message the creator can read; any other id gets the same refusal. |
| `ticket_create` | `derivedFrom` | `{docId, commentId?}`: declares that the title or description was taken from that Doc (or one of its comments), as the web app does for a Ticket made from a Doc selection. The server refuses with `audience_cannot_read` when the Project's readers could not read the Doc; a Doc or comment the creator cannot read is not found. The server cannot tell where text came from, so the declaration is the client's, on the web app and on MCP alike. |
| `project_create` | `teamIds` | Teams of the Workspace to link to the new Project (a link gives the Team's members no access until a Project admin gives the Team a role). An archived Team is refused. |
| `search` | `timeZone` | IANA zone (for example `Asia/Seoul`) whose midnight starts and ends the days of `before:` and `after:`; the web app sends its browser's zone. Default UTC, as when the web app sends none. An unknown zone is refused. |
| `ticket_revisions_list` | `before` | The revision number the page gave as `nextBefore`, passed back as the integer it is (a string of digits is accepted too). |
| `archive_list` | `text`, `kind`, `sort` | Filters and order of the web archive list. |
| `trash_list` | `text`, `archived`, `sort` | Filters and order of the web trash list (Project admins only, as before). |
| `message_list` | `afterSeq` | Reads toward newer messages (not together with `beforeSeq`); the page stays newest first and continues with `nextAfterSeq`. |
| `thread_messages_list` | `beforeSeq` | Reads toward older replies (not together with `afterSeq`); the page stays oldest first and continues with `nextBeforeSeq`. |

Differences that are meant: `conversation_changes_list` has no `beforeSeq` (a change feed is read forward from the
last seen `changeSeq`), and the web-only actions in [What MCP never does](#what-mcp-never-does) stay web-only.
Large files can also move through MCP transfer links (see [Files](#files)). A test
(`mcp_parity`) fails when one of the listed web fields disappears from a tool, and lists each meant difference with
its reason.

**Two checks keep a tool and its route the same, and a new pair joins both by adding a row.**

- *The schema check*, `server/crates/mcp/src/parity_table.rs` (`cargo test -p penfii-mcp parity_table`, under a second,
  no database), reads every `tool` row of `server/crates/mcp/coverage/*.tsv`, the route in `openapi.json` and the tool's
  input schema, and fails when they ask for or promise different things: the revision token (`expectedRevision`,
  `expectedVersion`, ...), the idempotency key, a text field that is not `{format, value}`, a limit
  (`maxLength`, `maxItems`, `minimum`, `maximum`), a body field or a query filter that has no counterpart, and a tool
  argument no route knows. A difference that is meant is written once, with its reason, in
  `server/crates/mcp/coverage/parity-exceptions.tsv` (`rule`, `tool`, `key`, `reason`); an exception that no longer
  matches a difference fails too, so the file cannot rot. `cargo test -p penfii-mcp print_parity_findings -- --ignored --nocapture`
  prints a new pair's differences as exception lines to triage.
- *The behaviour check*, `server/tests/integration/mcp_parity_behaviour.rs` (it runs with the integration suite, so in
  `make ci`; the file's test takes a few seconds), calls the route and the tool on two fixtures of the same shape and
  compares what the answers mean, not their words: missing, refused, conflict or invalid (`validation` on HTTP and
  `invalid_arguments` in MCP are the same family), that a hidden thing is missing to a person who cannot see it, that
  a stale revision conflicts, that a NUL is refused, that both take or both refuse blanks, the side effects (domain
  events, audit, inbox, activity and the outbox that feeds search and realtime) and that a keyed create replays once.
  The only side effect a route does not have is the Audit row the MCP layer writes for every destructive or
  administrative call, denied or not; the test takes exactly that one away. Add a `Row` to `rows()` or `more_rows()`:
  the tool, the route, the actor, the family both must answer with, and how to build the two calls from the fixture.
  A row that expects "missing" is first run by the owner, so a wrong path cannot pass for the right reason.

## Showing fewer tools

Some clients take only a limited number of tools (VS Code: 128 for one request). Add `toolsets` to the server URL
and `tools/list` shows only what it names:

| Server URL | `tools/list` shows |
|---|---|
| `https://penfii.example/mcp` (also `?toolsets=all` or an empty value) | everything the Workspace policy allows |
| `https://penfii.example/mcp?toolsets=core` | 37 tools for everyday Ticket, Doc and chat work, about 52,200 bytes |
| `https://penfii.example/mcp?toolsets=core,plan` | the core tools and the `plan` group |
| `https://penfii.example/mcp?toolsets=doc,file` | the `doc` and `file` groups |

The names are `core`, `all` and the groups `search`, `workspace`, `member`, `ticket`, `project`, `doc`,
`conversation`, `file`, `plan`, `automation`, `personal`, `org` and `admin` (`_meta["penfii/toolset"]` of each
tool). `workspace_list`, `workspace_overview`, `workspace_web_only` and `search` are always listed. An unknown
name, a second `toolsets` key or more than 20 names is refused by `initialize`, `server/discover` and `tools/list`
with `-32602` and `data.code` `unknown_toolset`, which lists the names.

This changes what is shown, not what is allowed: a tool outside the selection can still be called, and scopes,
the Workspace policy and the person's own permissions are checked on every call as before. Sign-in is the same;
the OAuth `resource` is the URL without the query. The instructions the server sends say which groups are shown.

The core tools are `workspace_list`, `workspace_overview`, `workspace_web_only`, `search`, `member_search`,
`me_get`, `project_get`, `project_workflow`, `project_ticket_types`, `label_list`, `ticket_get`, `ticket_by_key`,
`ticket_list`, `ticket_children_list`, `ticket_comments_list`, `ticket_attachment_list`,
`ticket_transition_options`, `project_changes_list`, `ticket_create`, `ticket_update`, `ticket_change_status`, `ticket_comment`,
`dependency_list`, `dependency_add`, `work_list`, `doc_tree`, `doc_get`, `doc_create`, `doc_text_edit`,
`doc_save`, `doc_comment_list`, `doc_comment_create`, `conversation_changes_list`, `message_list`,
`thread_messages_list`, `message_send` and `inbox_list`.

## Which server and which catalog

A client (or a person debugging one) can tell what it is talking to without comparing tool descriptions.
`serverInfo.version` is the Penfii version. `_meta["penfii/catalogVersion"]`, in the answers to
`initialize`, `server/discover` and `tools/list`, is a 16-character fingerprint of the tool catalog this
server serves (the name, description, input schema, hints and scopes of every tool, whatever the person's
policies hide). It is the same for everyone on one server and changes exactly when a tool is added,
removed or changed, so a client that cached an older list sees a different value and should list the
tools again. A tool a client still shows after the value changed comes from the client's own cache, not
from the server: reconnect it, or re-list the tools in the client. Every answer also carries the
`X-Request-Id` of [Diagnosing a failed MCP request](operations.md#diagnosing-a-failed-mcp-request).

### Catalog size

The full catalog under the standard Workspace policy is 266 tools and 307,412 bytes as a compact JSON
array (roughly 76,853 tokens if a token is counted as 4 bytes, a rough rule rather than a tokenizer;
measured 2026-12-29 with `measure_catalog` for v0.9.0). With destructive and administrative tools allowed it
is 287 tools and 329,711 bytes.
Descriptions are 64,747 bytes, input schemas 136,832, and the rest is annotations, security schemes and
`_meta`. The Automation tools (PFI-072, with the parity tools after it) are 19 of them under the standard
policy (23 when administrative and destructive tools are allowed: activating, enabling, re-approving and
deleting a rule are hidden by default) and 21,011 bytes, 6.8% of the catalog.
From the repository root, `tools/mcp-bench/response-sizes.sh` starts a throwaway PostgreSQL server on a
random loopback port and prints the measurement. The direct command,
`cargo test --test integration -- measure_catalog --ignored --nocapture` in `server/`, also needs
`DATABASE_URL` set to a throwaway PostgreSQL server that permits `CREATE DATABASE` (never the development
database on port 5432).

A connection that sends too many calls in a minute, or a person with too many requests at once, gets HTTP `429` with the JSON-RPC error data `retryAfterSeconds`; wait that long before calling again.

A client can ask for a shorter list with `toolsets` in the server URL ([Showing fewer tools](#showing-fewer-tools)). `tools/list` otherwise filters
by Workspace policy, not by the connection's scopes. Tool
descriptors have no `outputSchema` (the catalog measurement reports zero). A successful call includes
both `structuredContent` and a JSON text copy; when the serialized result exceeds 200,000 bytes, the text
copy becomes a 44-byte notice and the complete structured value remains. The response-size baseline below
documents the measured wire and content sizes.

A shorter form of the catalog (each description cut to its first sentence, about 15% fewer bytes) was built and
measured with two real clients, and **removed again** because it did not save anything those clients count: see
below.

### Measured with a real client

Two real clients ran five representative tasks (read a workspace name, create a Ticket, create a Doc with a table, comment on a Ticket, invite a person), three times each, once with the full catalog and once with the shortened one (a proxy added a key to `tools/list`). Claude Code 2.1.x (model `haiku`, the whole series made twice): every task was done (60 of 60), the first tool was the expected one in 59 of 60 runs, and the input tokens it reported were about 90,700 with the full catalog and 89,800 and 92,600 with the short one. Codex CLI 0.173 (default model, 15 runs per condition): every task was done in both, the first tool was the expected one in 14 of 15 (full) and 15 of 15 (short), tool calls per task 1.33 and 1.27, and the tokens it reported were about 18,150 and 17,820 (-2%, with a spread between tasks of more than a factor of two, so not a result). No client showed a saving that is more than noise, and the extra 15% of bytes did not hurt any of them either way. The shortened form was therefore **removed** (it would only have been code to keep). One or two clients, one model each and fifteen runs per condition is not enough to say more about other clients (OpenCode reaches the tools through its own search-and-execute wrapper, so the catalog never reaches its model whole; ChatGPT was not measured). The runner, a pass-through proxy and the way to reproduce this are in `tools/mcp-bench/`.

## Clients and how far each was checked

| Client | OAuth sign-in and scope reauth | Discovery and calls | Catalog change | Expiry and refresh | Grant revocation and next connection | MCP 429 shown to model |
|---|---|---|---|---|---|---|
| Claude Code 2.1.335–336 | Real client, CIMD and PKCE consent. Scope reauth previously verified. | Real client, workspace, Doc Markdown and 3 MB transfer with byte verification. | Real client on loopback. An existing session called the tool with no new `tools/list` in that turn. A new session requested the list and received the changed fingerprint. | Real client 2.1.336 on loopback. `workspace_list` succeeded before expiry and after automatic refresh in the same session. | Real client on shared QA. Revoke returned 204. The next session showed “Authentication required” and `needs-auth`. The model reported that the tool was unavailable. | Mock call, “Too many requests”. Live not verified. |
| Codex CLI 0.173.0 | Real client, earlier CIMD and PKCE consent and scope reauth. Native DCR and browser consent succeeded on loopback. Public HTTPS not verified. | Real client, loopback `workspace_list` and earlier workspace, ticket list, project and ticket creation. | Real client on loopback via the CLI’s App Server. The existing thread called the tool without a new `tools/list`. A new thread requested the list and received the changed fingerprint. | Real client on loopback. `workspace_list` succeeded before expiry. The next `codex exec` automatically refreshed after expiry and called the tool. | Real client on loopback. Revoke returned 204. The next `codex exec` got `401 invalid_token`, then `400 invalid_grant` on refresh. CLI stderr reported `AuthRequired`. The model found no Penfii tool to call. | Mock call, code −32000 and “Too many requests”. Live not verified. |
| OpenCode 2.4.3 | Real client. The earlier read-only grant yielded `insufficient_scope` for `doc_tree`. Manual `mcp auth` with `workspace:read doc:read` obtained consent. A loopback run with both scopes successfully called `doc_tree`. | Real client, authenticated workspace calls, a loopback Doc tree call and an earlier Markdown Doc call using a consent-issued token. | Real client on loopback. On the same OpenCode server process, both the resumed conversation and a new conversation called `doc_tree` after the restart without a new `tools/list`. A standalone process on another loopback stack at 524,288 bytes requested the list and received the current fingerprint. | Real client on loopback. `doc_tree` succeeded before expiry and after automatic refresh 146.7 seconds after issuance of the previous access token, whose life was 140 seconds. Separate calls also triggered proactive refresh. | Real client on loopback. Revoke returned 204. The next session received `401 invalid_token`, then `400 invalid_grant` on refresh. No `doc_tree` request followed. Exact CLI and final model wording not verified because the runs ended during discovery without a final response. | Mock call, HTTP 429 and “Too many requests”. Live not verified. |
| ChatGPT | not verified | not verified | not verified | not verified | not verified | not verified |

### Agent work scenarios and the shorter list (v0.8.0, 2026-12-24)

| Client | Scenarios 1–8, `core` | Scenarios 1, 5, 6, all tools | List with `?toolsets=core` |
|---|---|---|---|
| Claude Code 2.1.358 (`claude-haiku-5-5`) | 8 of 8 passed, one run each | 3 of 3 passed, one run each | 36 tools, the same names the server lists |
| Codex CLI 0.180.0 | not verified | not verified | 36 tools (own OAuth sign-in) |
| OpenCode 1.19.6 | not verified | not verified | not verified |

These runs were judged by what the server held afterwards, on a disposable loopback stack. The clients were given a
token in a header. Their own OAuth sign-in to the `?toolsets=core` address was checked separately (2026-12-25, loopback,
`mcp login --no-browser`): Claude Code 2.1.358 and Codex CLI 0.180.0 both signed in with the address without its query as
the OAuth resource, then listed 36 tools; Codex also called `workspace_list` (no tool was called through Claude Code's
own sign-in). Details and the figures of the scenario runs are in
[tools/mcp-bench](../tools/mcp-bench/README.md#agent-work-scenarios-pfi-265).

### Agent work scenarios (v0.9.0 development, 2026-12-29)

| Client | Scenarios 1–8 and 3b, `core` | Going on from a kept position in the change feed (9, 9b) |
|---|---|---|
| Claude Code 2.1.358 (`claude-haiku-5-5`) | 9 of 9 passed, one run each | both passed, one run each, one of them with a Viewer's rights |
| Codex CLI and other apps | not verified | not verified |

Commit `0a35bd40`, a disposable loopback server, no unintended write. A client that subscribes to resource updates was
not verified. Figures and limits are in [tools/mcp-bench](../tools/mcp-bench/README.md#agent-work-scenarios-pfi-265).

“Real client” means a CLI against Penfii. The short-TTL tests used disposable
loopback stacks with native OAuth and browser consent. The access, refresh idle
and refresh absolute lifetimes were 100, 600 and 1,200 seconds, respectively.
The OpenCode persistent-session probe used a 140-second access lifetime.
An HTTP 200 for `grant_type=refresh_token` shows rotation because Penfii commits
consumption of the previous refresh token, revocation of the old access tokens
and issuance of a new pair in the same operation. (Since v0.9.0 a refresh sent
twice within 30 seconds is answered with the same pair again, see
[Configuration](configuration.md#refresh-tokens).) The recorded observations
carry only protocol metadata and selected client messages.
[Loopback client evidence](../tools/mcp-bench/client-oauth-results.jsonl)
[Server refresh implementation](../server/crates/core/src/oauth/server.rs)

For the catalog test, the same server build kept its database and origin and
restarted with `PENFII_MCP_SMALL_FILE_MAX_BYTES` changed from 262,144 to
524,288. The `file_create_small` schema’s Base64 `maxLength` changed from
349,532 to 699,056 characters and the `catalogVersion` changed from
`5fe4d72baaa667f0` to `fe7b447b9adcab33`. The server still advertised
`listChanged: false`. A fresh list proves new-session discovery. An existing
session’s successful tool call without a list request shows its behavior for
that turn. The router integration suite separately checks how a policy change
affects a fresh list and calls to a tool that has been disabled.

An unauthenticated MCP initialization can return `401 missing_token` as part
of normal OAuth discovery. During the OpenCode persistent-session probe, the
web login endpoint also received a single HTTP 401. The probe’s subsequent
MCP calls succeeded. In the earlier Claude shared-QA revocation check,
the server logged `401 invalid_token` for the revoked access token, then
`400 invalid_grant` on refresh. Claude’s tool picker had no authenticated
Penfii tools in the new session.

In the earlier OpenCode scope test, the model reported
`Insufficient scope: required "doc:read workspace:read"`. The local scope
expansion uses the requested `workspace:read doc:read` configuration and
OpenCode’s native `mcp auth` flow.
[OpenCode 2.4.3 connection source](https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/mcp/connection.ts)

An earlier Codex attempt against shared QA stopped during OAuth discovery,
where the CLI rejected metadata served by the trusted private-IP HTTPS
endpoint. The loopback tests used matching Penfii public URL and issuer on
`localhost`. Public-HTTPS OAuth and the ChatGPT client remain not verified and
require external verification.
[Codex private-address OAuth issue](https://github.com/openai/codex/issues/55163)

Codex’s default local `mcp logout` reported a keyring deletion error after the server-side grants had been revoked. Running
logout for the disposable MCP entries with the file credential store succeeded.

The 401 and 429 “Mock call” observations use the actual CLIs against a loopback
fixture with Penfii-shaped responses. Each result comes from one call. The 429
case covers MCP tool throttling only and was exercised only on the mock. Claude
Code's mock 401 result reflects the fixture stopping at registration. OpenCode's
mock 401 showed HTTP 401 and `unauthorized` with OAuth disabled. Codex’s mock
401 showed “Authentication required”.
[Probe and reproduction](../tools/mcp-bench/README.md#client-error-probe-pfi-005)

ChatGPT requires a reachable QA endpoint and an account permitted to connect it.
That combination has not been exercised. OpenAI documents connection over public
HTTPS or a Secure MCP Tunnel. [OpenAI connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## Large results and follow-up reads

A successful MCP result has a structured value and normally a JSON text copy. Above
200,000 serialized bytes, the text copy becomes a notice and the structured value
still has the complete result. If the client only makes the notice available, reissue
`message_list` or `thread_messages_list` with a smaller `limit` and use the returned
sequence cursor for the next page. For Docs, choose `representation: "metadata"` for
revision and title, `"markdown"` for reading, or `"block"` with `blockIds` for selected
blocks. For inline file downloads, use `file_download_link` if the client can fetch
the bytes over HTTP. Lists accept a cursor and limit and return a `nextCursor` or directional cursor; the
allowed limits vary by tool. A `search` answer with fewer results than `limit`, or none, is not the end while it has a `nextCursor`: call again with it until there is no `nextCursor`. Its `fields` say where a hit is: a message has `updatedAt` and, in a DM, `dmWith` (the others in it); a Ticket has `updatedAt`; a file has `placeName`, `conversationKind` and `dmWith` for the one place it opens. `placeName` and `dmWith` of a file need the scope of that place (`conversation:read`, `ticket:read` or `doc:read`); `file:read` alone gives the ids. `board_get` accepts `perColumnLimit` from 1 to 50 (default 20), returns each
column's `ticketsReturned`, and sets `ticketsTruncated: true` only when that column was cut; `ticketCount`
remains the total. `ticket_list` and `work_list` take back only the `nextCursor` of the same list (same
Project and filters, or same scope, lens and `projectIds`): any other cursor, a number included, is refused, and
the caller starts again without one. Each page is read as of its own moment. A Ticket that moves between two
pages can come again or be missed. So can other Tickets when, between the pages, the columns are reordered or the
server numbers the Project's cards again (it does so when there is no room left between two cards), and in
`work_list` with `datasetTruncated` when Tickets are edited, because the cap keeps the most recently changed ones.
For a list that must be complete, read it again from the start. `work_list` sets `datasetTruncated` when the server's dataset cap cut its source data.
Selected capped answers use a `truncated` object that maps each cut array path to its original length;
this signal does not imply that every capped answer has a follow-up cursor. The personal lists (`later_list`, `favorite_list`, `favorite_folder_list`, `draft_list`, `subscription_list`, and the list `favorite_order` answers) are paged: `limit` (1 to 200, default 200) and `cursor`, and the answer is `{items, truncated, nextCursor}` where `truncated` is a boolean that is true exactly when more items follow (continue with `cursor` = `nextCursor`). The cursor is a position in the list as it is when asked, so a list that changes between two calls can repeat or skip an item. `doc_create` and `doc_save`
also accept `response: "summary"` to omit the page content from the write answer while retaining its
revision, `changed` and warnings. The [fixture measurements](../tools/mcp-bench/README.md#response-size-baseline-pfi-016)
include the wire size and verify where the notice appears.

`workspace_overview` answers in full while the whole JSON-RPC response body is at most 16 KB (16,384 bytes).
A larger Workspace is answered in part: every list (`teams`, `projects`, `channels`, `dms`) gets a share of the room, and
the answer adds `truncated` (cut list -> how many of it you can see), `nextCursor` (cut list -> where to go on) and a
one-sentence `notice`. Call it again with `section` (one of the four) and `cursor` (that list's `nextCursor`) for the
rest, until the answer has no `nextCursor`; such an answer holds only the list asked for. Teams, Projects and Channels
are in name order; direct messages of a cut or paged list are oldest first (the whole answer lists them by last
message). The cursor is a position in the list as it is when asked, so a list that changes between two calls can
repeat or skip an item.

Every answer also has the `accessVersion`, and each Channel and direct message a `lastChangeSeq`: see
[Following a Project](#following-a-project).

## What a risk class rests on

The class follows what the action does to data, which Core decides, and not who may run it.
Deleting a Ticket or Doc comment is **Destructive**: the Ticket comment's text is overwritten and its
files are removed, the Doc comment's files are removed, and the product keeps no copy to restore.
Deleting a message is **Write**: the earlier text stays in the message history and a repeat is
harmless. The files attached to it that nothing else uses are deleted with it, and that cannot be
undone. Changing who can read a Doc (`doc_set_visibility`, `doc_set_participants`), Team and channel
members and creating Projects are **Write**, as in the web app, where Core's manage rights and
self-promotion rules apply unchanged. Because showing a page to more people cannot be taken back, the
answer of `doc_set_visibility` and `doc_set_participants` has a `change` object (what was added,
removed or widened). A call that gives anyone more access must also say what it read: `expected`
(`visibility`, `scopeProjectId`, `scopeTeamId` from `doc_get`) for `doc_set_visibility`,
`expectedParticipants` (`userId` and `role` from `doc_participants`) for `doc_set_participants`. Without it,
or when it is no longer current, the answer is `version_conflict` and nothing changes. Removing access needs
no read ([the rule](api.md#sharing-a-doc)). Making a private channel public is **Administrative**. A tool that returns a list
returns it as `{"items": [...]}`, since MCP structured results are objects.

## Files

For ChatGPT attachment delivery and the proposed import flow, see the
[ChatGPT file input investigation](mcp-chatgpt-file-input.md).

`file_create_small` takes base64, and `file_download` and `attachment_download`
return base64. The decoded byte limit is 256 KiB by default, configurable from
1 through 512 KiB and capped by the Core file limit. An explicit value outside
that range or above `PENFII_FILE_MAX_BYTES` stops startup. If unset, a smaller
Core file limit lowers the effective default. Operators can change the limit with
[`PENFII_MCP_SMALL_FILE_MAX_BYTES`](configuration.md#mcp-gateway). The tool
descriptors show the effective limit. Base64 adds about one third to the bytes
before JSON and can be costly in model tokens.

A larger file, or a client that cannot pass bytes as text, moves **outside the conversation** by a short-lived
link, so the bytes never pass through the model:

- `file_upload_start` (Workspace, `filename`, `byteSize`) starts an upload and answers `uploadUrl`. The client sends
  `PUT uploadUrl` with `Content-Length` equal to `byteSize` (no `Authorization` header, no cookie); that request
  finishes the upload and its answer is the file. `file_status` then shows `state` (`AVAILABLE` means it is
  usable), and the file is attached like any upload (`ticket_attachment_add`, `doc_file_attach`, a message's
  `fileIds`).
- `file_download_link` (`fileId`) answers `downloadUrl`; `GET downloadUrl` returns the bytes, ranged requests
  included. The `fileId` may be a file of a Doc page the person can read, their own finished upload, or a file attached
  to a message, a Ticket or a Doc comment they can read (`message_list` and `ticket_attachment_list` carry it): the
  same right as the web's attachment download, decided again on every use.

The link is **a credential**, not a permission: it names one file and one direction, it adds no scope (the tools
need `file:write` and `file:read` as before) and no extra consent, and each time it is used the person must still be
an active member, the OAuth grant that asked for it must be live, and the current Workspace MCP policy must
allow the transfer direction. The file must still exist and be readable by that person for a download.
An upload link lives for 10 minutes. Once the upload is finished, a retry with a still-valid link answers
`200` with the file that was made and stores nothing. A download link lives for 5 minutes and works any
number of times in that time. The same size limit, memory budget, idle timeout,
type check, quarantine and audit as the web upload apply. Only the hash of the secret is stored; the address is
not written to a log, a receipt or an audit entry (issuing one is audited, without it). Treat the address like a
password: anyone who has it can use it until it ends. The client must be able to reach the server's service address
(`PENFII_PUBLIC_URL`); an expired or ended link answers `410 transfer_expired` and a new one is asked for. A call
issues a new credential each time and is not retry-safe: an upload started and never finished is removed by the
server later.

Which clients can make the HTTP request (a shell tool, a code runner) or fetch an address is a property of the client
and is recorded per client as it is verified. Use the web app if the client cannot
transfer the file over HTTP and the file does not fit inline. A download link takes a
readable `fileId`. Use the web app for an attachment whose file is accessible only
through the attachment ID.
## Resources and live updates

Besides tools, the server offers **Resources**: the same data a read tool returns, with a name (a URI) that a client can
read again and ask to be told about when it changes. A Resource is read with the same checks as its tool: the scope, the
Workspace MCP policy and the person's own permission. They are advertised as the `resources` capability in both
protocol eras (`server/discover` for 2026-07-28, `initialize` for 2025-11-25).

| URI | What `resources/read` returns | Same as the tool | Scope |
|---|---|---|---|
| `penfii://tickets/{ticketId}` | A Ticket | `ticket_get` | `ticket:read` |
| `penfii://tickets/{ticketId}/comments` | The Ticket's comments | `ticket_comments_list` | `ticket:read` |
| `penfii://projects/{projectId}/tickets` | The first 50 Tickets of a Project, in board order | `ticket_list` with `limit` 50 | `ticket:read` |

An id is written in lower case with hyphens, with no query, fragment or trailing slash; any other spelling is not a
Resource. `resources/templates/list` returns these three templates. `resources/list` returns one entry per Project the
person takes part in (not archived, 50 per page, `cursor` for the next page) and nothing without `ticket:read`; it does
not list Tickets (the list is the Project's own Resource). Channels, messages and Docs are not Resources yet: use the
tools (`conversation_changes_list` for new messages).

`resources/read` answers `{"contents": [{"uri", "mimeType": "application/json", "text"}]}`. `text` is the tool's
structured result as JSON, so a client that already parses a tool's result parses it again. Under 2026-07-28 the result
also carries `resultType: "complete"`, `ttlMs: 0` and `cacheScope: "private"`: do not cache a Resource, ask to be told.
**A Resource the person may not read is "not found", the same as one that does not exist**: the Ticket of a Workspace the
person is not in, a Project without a role, MCP turned off for the Workspace, a grant limited to another Workspace, a
wrong id and a spelling that is not a Resource all answer `-32602` "Resource not found" with `data.uri` (`-32002` in the
2025-11-25 era), with HTTP status `200` and no `contents`. A connection without `ticket:read` is told so with the usual
`403 insufficient_scope` (it names the scope; it says nothing about the Resource). For 2026-07-28 the `Mcp-Name` header of
`resources/read` is the URI and must equal `params.uri` (`-32020` otherwise).

### Being told about a change (`subscriptions/listen`, 2026-07-28)

A client opens a stream with one `POST /mcp`:

```json
{"jsonrpc": "2.0", "id": 7, "method": "subscriptions/listen",
 "params": {"notifications": {"resourceSubscriptions": ["penfii://tickets/…", "penfii://tickets/…/comments"]},
            "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}}}
```

with `Mcp-Method: subscriptions/listen`. The answer is `200 text/event-stream` that stays open (`Cache-Control: no-store`,
`X-Accel-Buffering: no`). Each event is `event: message` with one JSON-RPC message in `data`; a line that starts with `:`
is a keep-alive every 15 seconds. The first message is `notifications/subscriptions/acknowledged`
(`_meta["io.modelcontextprotocol/subscriptionId"]` is the request `id`) and lists, in
`notifications.resourceSubscriptions`, the URIs the server will watch. A URI that is not a Resource, does not exist or may
not be read by this person is **left out without an error**, as `resources/read` hides it. After that, each change is one
`notifications/resources/updated` with `params.uri` (and the subscription id): it carries no content. Read the Resource
again.

What tells a stream:

- A Ticket's revision (`penfii://tickets/{id}`) and the Project list that holds it, for a change made in the web app, by
  a tool, by an Automation rule or by another client of the same person. The Ticket Resource changes with its revisions
  (fields, status, assignee, Sprint, move, trash and restore); a reorder changes the list only.
- A comment added, edited or deleted changes `…/comments` only: comments are not Ticket revisions.
- A change in the Project that the Ticket revision does not show (a Sprint or Milestone edited, a Project's settings)
  makes the list notify once for every change of the Project, not once per Ticket.
- Nothing else: a change of another Project, an attached file only, a message, an Inbox entry and the like do not.

What a client can rely on, and what not:

- **At least once, no replay.** A burst of changes can be one notice per URI (a stream coalesces what it has not written
  yet), and a client that was disconnected reads again after it opens a new stream; there is no `Last-Event-ID` and no
  event id. Reading after a notice always gives the current state.
- **Access is checked again before every notice.** If the person lost access to a Ticket or Project (a role taken away, a
  member removed, MCP turned off for the Workspace) the next change makes **one** last `updated` for that URI (a read then
  says "not found") and the URI is dropped from the stream; nothing about the Resource's content is sent. Right
  before **each** notice it writes (a change and a "gone" alike, however many are waiting) the stream also asks the
  database whether the token, the grant and the account still stand, and ends without writing when they do not; a
  revoked grant, an expired token or a disabled account is never sent another notice. The same check runs every 30
  seconds, so a stream with nothing to say ends within 30 seconds of the revocation.
- **Streams end** when the client closes the connection (that is how a client cancels), when the access token expires (at
  most one hour), when the grant is revoked or the account disabled (at the next notice, or within 30 seconds), when the client does not read for
  30 seconds, and when the server stops. When the server ends it on purpose (the token's expiry, a restart) the last
  event is the JSON-RPC result of the opening request (`resultType: "complete"`, with the subscription id); an end without
  it is a failure and the client opens a new stream, reads again and continues.
- **A quiet stream is not a proof.** The server tells open streams from the memory of the process that handled the change,
  as it does for the web app's sockets ([Known limitations](known-limitations.md)); changes made through another instance
  reach a stream only through the check every 30 seconds of the Project's change feed (Ticket changes only). Run one instance.
- **Limits.** 50 URIs per stream, 4 open streams per grant, 256 per process; more is refused (`-32602` with `data.limit`
  for URIs, `429` for streams). Opening a stream and each `resources/read` or `resources/list` count as one call of the
  per-grant rate limit (120 a minute); keep-alives and checks do not.
- **The 2025-11-25 era has no subscription.** `resources/subscribe`, `resources/unsubscribe` and the GET stream of that
  revision are not implemented (`-32601`, `405`); a client of that era reads Resources and polls. There is no session.

**How far this was checked.** The official TypeScript SDK (`@modelcontextprotocol/client` 2.5.0) ran against a disposable stack through the web container (Caddy): `listResourceTemplates`, `listResources`, `readResource` (equal to `ticket_get`), `listen` with an acknowledgment that leaves out an unreadable URI, notices for a Ticket, comment and Project list change made on the web (with other Projects' and siblings' changes silent), a client `close()`, a revoked grant ending the stream within the 30-second check, and in the 2025-11-25 era a read without `listen` (`pfi132-mcp-resources.spec.ts`). That run found the web container compressing the stream, which it no longer does for `/mcp`. This is a protocol-level SDK run, **not** a product client: Claude Code, Codex CLI, OpenCode and ChatGPT were **not** run against Resources or `subscriptions/listen` (unverified); do not read the SDK result as support by those products.

A reverse proxy must not buffer or compress `/mcp` responses and must allow a response to stay open for an hour; see
[the MCP gateway](self-hosting.md#the-mcp-gateway-optional). Logging: a stream writes one `penfii::diag` line when it
opens and one when it closes ([Operations](operations.md#diagnosing-a-failed-mcp-request)) and one row in the call history
(`subscriptions_listen`), none with a URI or a token.

## Following a Project

A client that checks a Project again and again, or goes on after a restart, reads what changed instead of every Ticket:

1. `project_changes_list` without `after` answers no items, only the position (`nextAfter`). Keep it.
2. Read the Tickets (`ticket_list`).
3. `project_changes_list` with `after` = the position kept, again while `hasMore`; keep each new `nextAfter`.

Three things say where a client is, and none replaces another:

- **`cursor`** goes on inside one list, now. It belongs to that list and is not kept: a Ticket that moves between two pages
  can be missed or come twice ([Large results](#large-results-and-follow-up-reads)). The position taken in step 1 makes up
  for it, because step 3 names what moved meanwhile.
- **`after`** goes on in the Project's changes, also days later and after a restart. This is the one to keep. Each changed
  Ticket is one more call: when far more Tickets changed than the list has pages, reading the list again takes fewer calls.
- **A Resource notice** ([Resources and live updates](#resources-and-live-updates)) says at once that something changed, not
  what, and only while the stream is open. It is a reason to do step 3, which also finds what was missed without a stream.

An item is `changeSeq`, `ticketId`, `ticketRevisionNo` and `kind`, not the content: read the Ticket with `ticket_get`. The
trash, the archive and a move to another Project come as their kinds (`ticket.trashed`, `ticket.archived`,
`ticket.moved_out`). A change made between steps 1 and 2 comes a second time; none is missed. `limit` (1 to 200, default 50)
counts the changes looked at: one about a Ticket the person may not see is left out, so a page can be empty and still go
on. Without a Project role the answer is `not_found`.

Throw away every position, content and revision kept of this Project, and read it again, when

- the answer is `resync_required`: the position is above the newest change or older than what the feed still says, which
  happens after the permanent deletion of another Project and after a restored backup (`admin-cli after-restore`), or
- `projectAccessVersion` (in this answer) is not the one kept: the person may see other Tickets here than before,
  also of Tickets shown here from other Projects. Being removed from a private channel, for example, makes no entry in the
  feed. The value is only compared, it has no order.

`accessVersion` in `workspace_overview` is about the whole Workspace: somebody's access changed, maybe not this person's,
or a Ticket went to the trash or came back. It is a reason to look again (`project_changes_list` of the Projects you
follow), not to throw everything away. Text that was kept can name things the person may no longer read.

Not in this feed: edits of a Sprint, a Milestone, the workflow or the Project's settings (read them again), Docs
(`doc_activity_list`), and a change to the source of a Mirror, which is in the feed of the Ticket's own Project. For
conversations, compare the `lastChangeSeq` of each Channel and direct message in `workspace_overview` with the position
kept and call `conversation_changes_list` only where it is higher.

No real AI client was tried with this order of calls yet (unverified).

## Conversation changes

There is no WebSocket in MCP, and Channels are not [Resources](#resources-and-live-updates) yet. `conversation_changes_list` returns what changed after a cursor; poll it. A cursor below the oldest change still kept (the replay floor) or above the newest one, which the WebSocket answers with `resync_required`, is `resync_required` here and on `GET /v1/conversations/{id}/changes` too: read the messages again and follow from the newest `changeSeq`; `afterSeq` 0 starts at the oldest kept change. A write made through MCP tells the web app's open sockets exactly what the same write over HTTP tells them (same notices, same order, one `changeSeq` sequence).

## Who did it

A tool acts as the person, so what it changes is theirs, as in the web app. Every call is also logged
(`mcp_call_log`: person, client, grant, Workspace, tool, outcome; never a payload), and everything the
call writes (Ticket revisions, Activity, domain events, audit entries) records that call as its command.
So a Ticket's History and Activity say *via &lt;client&gt;* for what a client wrote, for one Ticket or
for each Ticket of `ticket_bulk_update`, and the audit log names the client next to the person (the
entry's data has `via: "mcp"`, `grantId`, `clientPk` and `mcpCallId`). What the web app does names no
client. A failed change writes nothing and a replayed call (the same `idempotencyKey`) writes nothing
again, so neither is credited to a call. No token or secret is stored with any of it.

Doc activity and Doc Versions name the client the same way (`via`, in `doc_activity_list`, `doc_version_list`
and the web app). The name is read from the call log, which is kept for 365 days by default: after that nothing
says *via*, so a row without it does not prove that the person did it by hand.

## Retries

A write that takes `idempotencyKey` returns the first result when the same key comes with the same
request, refuses the same key with a different request (`idempotency_conflict`), and without a key may
write twice. Keys belong to the person and are remembered for **at least 7 days**; after that a repeated call is a
new one (it writes again, and a write with `expectedRevision` answers `version_conflict`). `channel_create` with a name another channel of the same place
has is refused (`channel_name_taken`); a client retries it with the same key, which returns the channel it made.

**Which tools take a key.** Every tool whose repeat would make a second thing a person can see, unless the
thing is unique by itself. With a key: `ticket_create` and the other Ticket writes, `message_send` and the
reactions, `channel_create`, `doc_create`, `doc_comment_create`, `ticket_comment`, `invitation_create`,
`invitation_reissue`, `project_create`, `team_create`, `department_create`, `label_create`, `workflow_state_create`, `doc_version_create`, `automation_rule_create`, `automation_rule_duplicate`, the planning tools (`sprint_*`, `milestone_create`, `dependency_add`, `view_create*`).
`doc_create` returns the page as it is now, read with the person's rights at the retry, together with
`createdRevisionNo`, the revision it was created at: a `revisionNo` that is higher says someone saved it
since, and nothing of theirs is overwritten. A comment retried with its key is returned as it is now; a
Ticket, page or comment that is gone, or that the person can no longer read, is `not_found` at the retry,
whatever the first call made. A receipt holds the id of what was made and never its text (a comment body,
a page, a link or a secret): the retry reads the thing again.

**What is kept out of receipts.** Invitation links and the secret in them are never kept (see
[`invitation_create`](#tools)): a retried `invitation_create` or `invitation_reissue` returns the invitation
without a link (`linkProblem: link_not_recoverable`), never makes a second invitation, and never voids the
link of the first answer. A later tool that returns a short-lived transfer credential or a temporary
download address follows the same rule.

**Without a key by design.** `later_add` and `project_pin_add` (one active entry per item), and `favorite_add` repeat to the
same result. File tools are covered with the file transfer. A retry of `workflow_state_create` returns the state
and the workflow version it made, also when the workflow has moved on since; a retry of `doc_version_create`
returns the Version it made and not the `doc_version_unchanged` refusal the repeat would otherwise meet.

**A saved page whose answer was lost.** `doc_save` carries `expectedRevision`. If the answer was lost,
read the page (`doc_get`): when its `revisionNo` moved and the content is what you saved, the save went
through. Saving again with the old `expectedRevision` is `version_conflict` with `currentRevision`, and it
is never turned into a success, so someone else's change is not overwritten.

**Bulk changes.** `ticket_bulk_update` (and `POST /v1/workspaces/{id}/tickets/bulk`) keeps one record per
Ticket, not one per request. A Ticket that was changed, or refused for a lasting reason (`not_found`,
`forbidden`, `validation`, a business rule), is answered the same way when the same key is sent again, and the
same key with another change is `idempotency_conflict`. A lasting refusal is answered again with that key also
after its cause is gone: send a new key then. A Ticket that failed for a passing reason
(`db_unavailable`, `storage_unavailable`, `storage_full`, `internal`, `rate_limited`, `version_conflict`) has
no record: send the same request with the same key again to try those Ticket ids; the ones already changed are
not changed twice. A bulk change sets a value and takes no `expectedRevision`, so for each Ticket the last
write wins.

## Tools

Tool names are `<area>_<action>`. Ids come from the tool named in the description (for example
`workspace_overview` for ids of Projects and Channels, `member_search` for people).
### admin
| Tool | Scope | Risk | What it does |
| `archive_list` | `admin:read` | read | Archived Tickets of a Project the person can read, newest first, paged (limit up to 50, opaque cursor; total counts every archived Ticket the person can see) |
| `workspace_storage` | `admin:read` | read | How much a Workspace's files take, by where they are used, and the limits and clean-up settings |
| `audit_list` | `admin:read` | read | Audit entries of a Workspace, newest first, paged (limit up to 50, cursor), filtered by `action` |
| `recovery_channels_without_manager` | `admin:read` | read | Channels with no active manager |
| `recovery_docs_without_manager` | `admin:read` | read | Docs with no active manager |
| `recovery_projects_without_admin` | `admin:read` | read | Projects of a Workspace with no active admin (owner/admin per Core) |
| `trash_list` | `admin:read` | read | Trashed Tickets of a Project (key, title, deleted time and who deleted them) for a Project admin, most recently trashed first, paged (limit up to 50, opaque cursor; total counts the whole trash) |
| `webhook_revoke` | `conversation:write` | destructive | Stop a channel webhook for good (no secret in the answer; cannot be undone; the standard policy turns it off) |
| `webhook_list` | `admin:read` | read | Webhooks of a channel: id, name, auth mode, acting user, revoked flag and dates |
### automation

| Tool | Scope | Risk | What it does |
|---|---|---|---|
| `automation_rule_activate` | `project:manage` | administrative | Approve the validated scope and make the draft the active version |
| `automation_rule_create` | `project:write` | write | Create a draft rule in a Project (or, with scopeKind WORKSPACE, over several Projects), from a template (templateId + templateInputs) or from a definition; with `idempotencyKey` a retry returns the rule that was made |
| `automation_rule_deactivate` | `project:write` | write | Stop a rule |
| `automation_manual_rules` | `project:read` | read | The active manual rules that can run on a Project's Tickets or on the Project: ruleId, name, button label, target kind, the inputs each asks for and the most targets per run |
| `automation_owner_candidates` | `project:read member:read` | read | People who may own a rule of this scope (active members who may manage it), up to 20, owners and admins first |
| `automation_rule_delete` | `project:manage` | destructive | Delete a rule: it stops at once, its queued runs are canceled and it leaves the lists |
| `automation_rule_duplicate` | `project:write` | write | Make a new draft rule from this rule's draft, named "<name> (copy)" and owned by you; with `idempotencyKey` a retry returns the copy that was made |
| `automation_rule_enable` | `project:manage` | administrative | Turn a DISABLED rule's published version back on, approved by you for its scope (scopeHash from `automation_rule_reapproval_get`) |
| `automation_rule_get` | `project:read` | read | Read one rule: its draft (trigger, branches, scope, settings) and draftRevision, the active version, and the approval (who approved which scope, and whether it is still valid) |
| `automation_rule_list` | `project:read` | read | List the Automation rules you may manage in a Workspace, with state (DRAFT, ACTIVE, DISABLED, SUSPENDED and why), owner and active version, and `recentProblems` (failed or blocked runs of the last 7 days, when the latest ended, the result of the latest finished run) |
| `automation_rule_preview` | `project:read` | read | Judge the saved draft against one Ticket you can read and say which branch would run and which actions with their parameters filled in |
| `automation_rule_reapprove` | `project:manage` | administrative | Approve a SUSPENDED rule's published version and scope again as yourself |
| `automation_rule_reapproval_get` | `project:read` | read | The scope of the published version, whether you may approve it, and its scopeHash |
| `automation_rule_run` | `project:write` | write | Run an active manual rule on Tickets (or its Project) with the inputs it declares |
| `automation_rule_runs` | `project:read` | read | The rule's runs, newest first: state (SUCCEEDED, NO_MATCH, PARTIAL, FAILED, BLOCKED_PERMISSION, BLOCKED_WORKFLOW, BLOCKED_MAPPING, BLOCKED_LOOP, SKIPPED, CANCELED), target, trigger and who triggered it |
| `automation_workspace_runs` | `project:read` | read | The runs of every rule you may manage in the Workspace, newest first, with the rule's name; filter by rule, result (state) and the time they were queued |
| `automation_rule_version_restore` | `project:write` | write | Replace the rule's draft with a published version; the active version keeps running |
| `automation_rule_versions` | `project:read` | read | The versions the rule was activated with, newest first |
| `automation_rule_update` | `project:write` | write | Change a rule's name, description, owner or draft |
| `automation_rule_validate` | `project:read` | read | Check the saved draft without changing anything |
| `automation_run_get` | `project:read` | read | One run with each step's state and error code, which branches were judged, and canRetry |
| `automation_run_retry` | `project:write` | write | Queue a failed or blocked run again |
| `automation_template_list` | `workspace:read` | read | The ready-made rule drafts (assign when a ticket reaches a status, triage new tickets, comment when done, due-date reminders, parent start and complete, weekly status, an escalate button, a recurring task, a sprint start notice, a move to another project or a QA-board Mirror at a status) and the inputs each needs; the two cross-project ones make a workspace rule, which a workspace admin creates |

### conversation
| Tool | Scope | Risk | What it does |
| `channel_create` | `conversation:write` | write | Create a channel (PUBLIC or PRIVATE), optionally linked to a Project the person may use (and narrowed to one of its Teams) |
| `channel_join` | `conversation:write` | write | Join a PUBLIC channel as the connected person |
| `channel_leave` | `conversation:write` | write | Leave a channel as the connected person (userId is that person; the channel keeps its history) |
| `channel_member_add` | `conversation:write` | write | Add a person to a channel when the channel's rules let the connected person do so (managers, or members when allowMemberInvites) |
| `channel_member_remove` | `conversation:write` | write | Remove another member from a channel (channel managers only) |
| `channel_member_set_role` | `conversation:write` | write | Change a channel member's channel role (channel managers only) |
| `channel_members_list` | `conversation:read` | read | List the members of a channel with their channel role |
| `channel_set_visibility` | `conversation:write` | administrative | Change a channel between PUBLIC and PRIVATE (channel managers only) |
| `channel_update` | `conversation:write` | write | Change a channel's name, its description and whether members may invite others (channel managers only) |
| `conversation_changes_list` | `conversation:read` | read | Poll what changed in a conversation (new, edited, deleted messages, reactions) after a changeSeq cursor |
| `conversation_get` | `conversation:read` | read | Read one conversation (channel or DM): kind, last message/change sequence, the channel's settings, DM participants and this person's read state |
| `conversation_mark_read` | `conversation:write` | write | Move the connected person's read position forward |
| `conversation_mark_unread` | `conversation:write` | write | Mark messages from fromSeq on as unread for the connected person (the web app's "mark as unread") |
| `conversation_read_state` | `conversation:read` | read | This person's read position in a conversation (generation, readThroughSeq, manualUnreadFromSeq) |
| `dm_create` | `conversation:write` | write | Open (or return) the direct message between exactly the people in userIds, who must include the connected person |
| `message_delete` | `conversation:write` | write | Delete a message (the author, or a channel manager) |
| `message_edit` | `conversation:write` | write | Replace the whole body of the connected person's own message (body as {"format":"markdown","value":"..."} using the format wrapper) |
| `message_history` | `conversation:read` | read | Read the earlier versions of one of the connected person's own messages (or of any message when they audit the channel) |
| `message_list` | `conversation:read` | read | List a conversation's top-level messages, newest first (thread replies are in thread_messages_list) |
| `message_locate` | `conversation:read` | read | Where one message sits: its conversation, thread root and `streamSeq`, to read the messages around a search hit |
| `message_react` | `conversation:write` | write | Add an emoji reaction as the connected person |
| `message_send` | `conversation:write` | write | Post a message in a channel or DM as the connected person (not as a bot); the MCP client is recorded in the audit trail |
| `message_unreact` | `conversation:write` | write | Remove the connected person's own emoji reaction |
| `thread_mark_read` | `conversation:write` | write | Move the connected person's read position in one thread forward |
| `thread_mark_unread` | `conversation:write` | write | Mark a thread from fromSeq on as unread for the connected person |
| `thread_messages_list` | `conversation:read` | read | List a thread: the root message and its replies, oldest first |
| `thread_read_state` | `conversation:read` | read | This person's read position in one thread (generation, readThroughSeq) |
### doc
| Tool | Scope | Risk | What it does |
| `doc_activity_list` | `doc:read` | read | What happened to the pages you can read, newest first (CREATED, EDITED, COMMENTED, VERSION), as the web app's doc activity; paged by cursor |
| `doc_blocks_edit` | `doc:write` | write | Compatibility stub returning `tool_replaced` with a hint to use `doc_text_edit` |
| `doc_comment_create` | `doc:write` | write | Add a comment to a Doc the person can read (body as {"format":"markdown","value":"..."} using the format wrapper) |
| `doc_comment_delete` | `doc:write` | destructive | Delete a comment (the person's own, or any as the page's manager, as the web app allows) |
| `doc_comment_edit` | `doc:write` | write | Replace the whole body of a comment the person wrote (comment id from doc_comment_list); body as {"format":"markdown","value":"..."} using the format wrapper |
| `doc_comment_list` | `doc:read` | read | List the comments of a Doc, oldest first, with cursor paging (limit 1 to 50) |
| `doc_create` | `doc:write` | write | Create a Doc page in a Workspace |
| `doc_delete` | `doc:delete` | destructive | Move a Doc, and in the same step the pages below it that the person may manage, to the trash (restricted pages they were never given stay live and go up one level, not revealed). Nothing is erased; erasing for good is web-only |
| `doc_file_attach` | `doc:write` | write | Attach a file the person uploaded (finished, not yet used by a message) to a Doc page so Markdown can reference it as penfii:file/<fileId> |
| `doc_get` | `doc:read` | read | Read viewer Markdown, revisionNo and metadata, or just metadata |
| `doc_home` | `doc:read` | read | The doc home counts and key pages per Project (the pages you can read), or of one Project |
| `doc_move` | `doc:write` | write | Move a Doc under another parent (parentId null: top level) and, with beforeId, before that sibling |
| `doc_move_preview` | `doc:read` | read | What `doc_move` would do with the same arguments, or the rule that would stop it, changing nothing |
| `doc_participants` | `doc:read` | read | List the people with an explicit role (MANAGER, EDITOR, VIEWER) on a Doc |
| `doc_project_conflict_repair` | `doc:write` | write | Repair one page of a tree that mixes Projects: ADOPT_PARENT_PROJECT or DETACH (refused if the page was moved meanwhile) |
| `doc_project_conflicts_list` | `doc:read` | read | The pages you manage whose Project differs from their parent's |
| `doc_recent_list` | `doc:read` | read | Your own recently opened, edited or commented pages (opening is recorded by the web app only), paged by cursor |
| `doc_record_delete` | `doc:delete` | destructive | Delete one automatic record for good, for a manager of the page: its title, text and the files only it held are removed, and it cannot be restored |
| `doc_record_get` | `doc:read` | read | Read one automatic record of a Doc with its content |
| `doc_record_list` | `doc:read` | read | List the automatic records of a Doc, newest first: the title and text a save replaced when another person or AI app had written it, or ten minutes into one writer's saves |
| `doc_record_restore` | `doc:write` | write | Restore an automatic record as a new revision of the page, as doc_version_restore does with a Version (needs the current revisionNo; a stale one is version_conflict) |
| `doc_references` | `doc:read` | read | List the Docs that reference this Doc (only sources the person can read), with cursor paging |
| `doc_resolve_references` | `doc:read ticket:read` | read | Resolve Ticket/Doc/person ids to titles and places for the ones the person may see (what a chip in a page shows) |
| `doc_restore` | `doc:write` | write | Restore a page from the trash (a page manager), with the pages that went to the trash with it; without `parentId` it goes back where it was, otherwise the answer says `restore_place_required` (see `doc_restore_places`) or `no_restore_place` |
| `doc_restore_places` | `doc:read` | read | The places a page in the trash can be restored to (the top of the tree and the pages the person may add pages under); it never names the old place |
| `doc_save` | `doc:write` | write | Replace the title and the whole content of a Doc with the given content if expectedRevision is current |
| `doc_set_participants` | `doc:write` | write | Replace the participant list of a Doc (the whole list; read doc_participants first) |
| `doc_set_visibility` | `doc:write` | write | Set a Doc's visibility to WORKSPACE, PROJECT (with scopeProjectId, optionally scopeTeamId) or RESTRICTED (only participants, see doc_set_participants) |
| `doc_template_create` | `doc:write` | write | Save a Doc the person can read as a template with a name |
| `doc_template_delete` | `doc:write` | write | Delete a Doc template (its creator or a manager, as the web app allows) |
| `doc_template_get` | `doc:read` | read | One Doc template with its version and content |
| `doc_template_list` | `doc:read` | read | List the Doc templates of a Workspace (id, name, version) for doc_create |
| `doc_template_update` | `doc:write` | write | Rename a Doc template or replace its content (its creator or an admin), from the version `doc_template_list` gave |
| `doc_text_edit` | `doc:write` | write | Apply ordered edits to viewer Markdown at `expectedRevision` and return the resulting revision, hash and changed ranges |
| `doc_trash_list` | `doc:read` | read | The pages of the Workspace that are in the trash and that the person may read, newest first, with whether they may restore each (`canRestore`); Docs are never removed automatically |
| `doc_tree` | `doc:read` | read | List the Doc pages of a Workspace as a tree (id, title, parentId, projectId, visibility) that the person may see; restricted pages they cannot read are absent |
| `doc_update` | `doc:write` | write | Change a Doc's title and/or the Project it belongs to (projectId null removes it from its Project) |
| `doc_version_create` | `doc:write` | write | Freeze the saved Doc as the next Version (needs the current revisionNo) |
| `doc_version_get` | `doc:read` | read | Read one frozen Version of a Doc with its content |
| `doc_version_list` | `doc:read` | read | List the frozen Versions of a Doc, newest first (versionNo, title, author, time, whether it equals the saved page, origin: manual or beforeRestore) |
| `doc_version_restore` | `doc:write` | write | Restore an older Version as a new revision of the page, the one operation behind the web app's Restore and `POST /v1/docs/{id}/versions/{versionNo}/restore` (needs the current revisionNo; a stale one is version_conflict); references you cannot read stay as stored and are not shown; the page as it was is kept as a Version first when no Version holds it (keptVersionNo) |
| `doc_views_forget` | `doc:write` | write | Remove your own record of opening one page (of `workspaceId`; a page of another Workspace is `not_found`) or, without `docId`, all pages of the Workspace |
### file
| Tool | Scope | Risk | What it does |
| `attachment_download` | `file:read` | read | Read the bytes of a file attached to a message, a Ticket or a Doc comment (attachmentId, not fileId) as base64, within the effective inline limit; use `file_download_link` with its `fileId` for a larger file |
| `file_create_small` | `file:write` | write | Upload a file as base64 into a Workspace, within the server’s inline size limit |
| `file_delete` | `file:write` | destructive | Delete one of YOUR uploads that is not attached to anything yet (fileId from file_create_small) |
| `file_download` | `file:read` | read | Read the bytes of a file the person may open (a file of a Doc they can read, or their own finished upload; for an attached file use `attachment_download`) as base64, within the effective inline limit; use `file_download_link` for a larger file |
| `file_download_link` | `file:read` | read | A short-lived link (about 5 minutes) to the bytes of a file the person may open (a file of a Doc they can read, their own finished upload, or the fileId of a file attached to a message, a Ticket or a Doc comment they can read), for a client that fetches them itself with `GET downloadUrl` (ranged requests work; no Authorization header is needed) |
| `file_status` | `file:read` | read | The state of a file the person may ask about: their own upload (UPLOADING, QUARANTINED, AVAILABLE, REJECTED) or a file they can read |
| `file_upload_start` | `file:write` | write | Start an upload for a file the client sends itself, outside this conversation: the answer has `uploadUrl`, which is a short-lived credential (about 10 minutes) for this one file |
| `ticket_attachment_add` | `file:write ticket:write` | write | Attach a file you uploaded to the body of a Ticket |
| `ticket_attachment_list` | `file:read ticket:read` | read | List the files attached to the body of a Ticket (id, fileId, filename, byteSize, mime, state, who attached) |
| `ticket_attachment_remove` | `file:write ticket:write` | destructive | Remove an attachment from the body of a Ticket; the file is deleted with it and cannot be restored |
### member
| Tool | Scope | Risk | What it does |
| `member_search` | `member:read` | read | Find people in a Workspace by name or e-mail fragment |
### org
| Tool | Scope | Risk | What it does |
| `department_create` | `team:write` | write | Create a department, optionally under a parent |
| `department_delete` | `team:write` | write | Delete a department; its Teams and sub-departments move up one level, so no Team, member or Project access is lost |
| `department_list` | `workspace:read` | read | The Workspace's department tree (id, name, parent, position) |
| `department_place_team` | `team:write` | write | Place a Team in a department, or take it out (departmentId null) |
| `department_update` | `team:write` | write | Rename or move a department |
| `invitation_create` | `member:write` | write | Invite an e-mail address to join as MEMBER (optionally into a Team); returns the invitation link. Refused with `invitation_open` when the address has a valid invitation |
| `invitation_list` | `member:read` | read | Invitations of a Workspace with status, role, expiry and mail status (SENT, FAILED, NOT_CONFIGURED) |
| `invitation_reissue` | `member:write` | write | Give an open MEMBER invitation a new link and expiry (the old link stops working), mail it when possible and return the new link |
| `invitation_revoke` | `member:write` | write | Cancel an open invitation; its link stops working |
| `member_directory` | `member:read` | read | People of a Workspace as every member sees them (name, e-mail, role, `state`: ACTIVE first, then INACTIVE) |
| `member_list` | `member:read` | read | The Workspace's member roster with roles and states (needs an owner/admin per Core) |
| `member_offboarding_impact` | `member:read` | read | Projects and channels that would be left without an admin or manager if the person left, and `openAssignedTicketsVisible`, the open Tickets assigned to them that you can read. Without `ticket:read` the number is left out and `note` says so |
| `team_archive` | `team:write` | write | Archive a Team (reversible with team_restore) |
| `team_create` | `team:write` | write | Create a Team with its first members (at least one, each MANAGER or MEMBER) |
| `team_member_remove` | `team:write` | write | Take a person out of a Team (not out of the Workspace); `removed: false` when the person was not a member |
| `team_member_set` | `team:write` | write | Put an active member in a Team, or change their role |
| `team_members` | `member:read` | read | A Team's roster with roles (MANAGER, MEMBER) |
| `team_projects` | `workspace:read` | read | Projects linked to a Team with the Team's participation role |
| `team_restore` | `team:write` | write | Bring an archived Team back |
| `team_update` | `team:write` | write | Rename a Team or change its description |
| `workspace_create` | `workspace:write` | write | Create a Workspace owned by the person, where the instance allows it (usually only the first one; otherwise `workspace_creation_closed`) |
| `workspace_update` | `workspace:write` | write | Change the Workspace name or time zone (owner/admin per Core) |
### personal
| Tool | Scope | Risk | What it does |
| `channel_mute_list` | `personal:read` | read | List the ids of the channels you muted, in all Workspaces |
| `channel_mute_set` | `personal:write` | write | Mute or unmute a channel for yourself (it stays quiet in your Inbox and badges) |
| `draft_delete` | `personal:write` | write | Discard one of your drafts (draftId from draft_list) |
| `draft_list` | `personal:read` | read | List your unsent message drafts in a Workspace (only yours; drafts of conversations you can no longer write to are left out) |
| `draft_save` | `personal:write` | write | Save your draft for a channel, DM or thread compose box |
| `favorite_add` | `personal:write` | write | Add something you can read to your favorites |
| `favorite_folder_create` | `personal:write` | write | Create a folder for your favorites |
| `favorite_folder_delete` | `personal:write` | write | Delete one of your favorite folders; its favorites move to the top level and are kept |
| `favorite_folder_list` | `personal:read` | read | List your favorite folders in a Workspace |
| `favorite_folder_order` | `personal:write` | write | Set the order of your favorite folders: folderIds lists all of them in the new order |
| `favorite_folder_rename` | `personal:write` | write | Rename one of your favorite folders |
| `favorite_list` | `personal:read` | read | List your favorites in a Workspace in your order, with folders |
| `favorite_move` | `personal:write` | write | Put a favorite into one of your folders, or to the top level with folderId null |
| `favorite_order` | `personal:write` | write | Set the order of your favorites: items lists favorites (kind, targetId) in the new order; with every favorite listed it sets the whole order, and scope LISTED reorders only the listed ones among their own places |
| `favorite_remove` | `personal:write` | write | Remove one thing from your favorites |
| `inbox_list` | `personal:read` | read | List your Inbox (or the archive) in a Workspace, newest first, with unreadCount |
| `inbox_read_all` | `personal:write` | write | Mark all your unread Inbox items in a Workspace read (optionally only one notification group) |
| `inbox_update` | `personal:write` | write | Mark one of your Inbox items read or unread, archive, unarchive, or snooze it (until required) |
| `later_add` | `personal:write` | write | Save a Ticket, message or file you can read to your Later list, with an optional note |
| `later_list` | `personal:read` | read | List what you saved for later in a Workspace (Tickets, messages, files) with note, state, version and reminder |
| `later_reminder_cancel` | `personal:write` | write | Cancel the reminder of a Later item |
| `later_reminder_set` | `personal:write` | write | Remind you of a Later item at dueAt (in the future); a new reminder replaces the old one |
| `later_remove` | `personal:write` | write | Remove one of your Later items (and its reminder) |
| `later_update` | `personal:write` | write | Change the state (ACTIVE, DONE, ARCHIVED) or note of one of your Later items |
| `me_avatar_remove` | `personal:write` | write | Remove your profile photo; people then see your initials |
| `me_avatar_set` | `personal:write`, `file:read` | write | Use a finished file you can read (your own upload, or a file of a Doc you may read; by `fileId`) as your profile photo: PNG, JPEG, GIF or WebP, at most 512 KB, the same checks as the web upload |
| `me_get` | `personal:read` | read | Your own account profile: id, name, e-mail, time zone, job title, status |
| `me_update_profile` | `personal:write` | write | Change your display name, job title, time zone, status, or the language of your e-mail and push notifications |
| `notification_preferences_get` | `personal:read` | read | Your notification level (ALL or DIRECT_ONLY), quiet hours and current version |
| `notification_preferences_set` | `personal:write` | write | Set your notification level and quiet hours (expectedVersion from notification_preferences_get) |
| `subscription_get` | `personal:read` | read | Whether you follow a Ticket, a Project or a thread (its root message), and how (mode AUTO after taking part, EXPLICIT when chosen, OPT_OUT when refused, NONE when never followed) |
| `subscription_list` | `personal:read` | read | List the Tickets, Projects and threads you follow in a Workspace |
| `subscription_set` | `personal:write` | write | Follow or stop following a Ticket, a Project or a thread |
### plan
| Tool | Scope | Risk | What it does |
| `board_get` | `plan:read` | read | The board of a Project: workflow columns with the Tickets the person can see, capped per column (perColumnLimit, default 20; each column says its ticketCount) |
| `dependency_add` | `plan:write` | write | Make ticketId depend on predecessorId (BLOCKS or RELATED) |
| `dependency_list` | `plan:read` | read | Blocking and related Tickets of one Ticket with dependency ids and waiver state |
| `dependency_remove` | `plan:write` | write | Delete a dependency link (the Tickets stay) |
| `dependency_restore` | `plan:write` | write | Make a waived dependency blocking again; a reason is recorded |
| `dependency_waive` | `plan:write` | write | Let the blocked Ticket proceed although its blocker is open; a reason is recorded in history |
| `milestone_create` | `plan:write` | write | Create a Milestone in a Project |
| `milestone_update` | `plan:write` | write | Change name, description, target date or state (OPEN, REACHED, CANCELED) of a Milestone |
| `milestone_delete_preview` | `plan:read` | read | Read the visible linked Ticket counts and version for a canceled Milestone |
| `milestone_delete` | `plan:write` | write | Delete a canceled Milestone, keeping its Tickets and optionally relinking them |
| `plan_get` | `plan:read` | read | Sprints (newest first; with their ids, dates, state and `version`) and Milestones of a Project: the starting point for every other planning tool; Sprints newest first, Milestones in the web app's order, paged with `limit` (up to 100) and `cursor` (`totals`, `nextCursor`), nothing cut |
| `plan_schedule` | `plan:read` | read | Tickets of a Project with their start/due schedule and the blocking dependencies between them, paged with `cursor` |
| `report_project_activity` | `plan:read` | read | Latest Ticket activity of a Project, newest first (limit up to 50; the server keeps the latest 100) |
| `report_status_summary` | `plan:read` | read | Ticket counts of a Project by workflow state category |
| `report_velocity` | `plan:read` | read | Completed work of the Project's closed Sprints, newest first (default 6, at most 12) |
| `sprint_archive_cancel` | `plan:write` | write | Cancel the scheduled archive of a closed Sprint |
| `sprint_archive_reschedule` | `plan:write` | write | Set the future time at which a closed Sprint's finished work is archived |
| `sprint_archive_schedule` | `plan:read` | read | The scheduled archive of a closed Sprint's finished work (or none), with its `version` |
| `sprint_cancel` | `plan:write` | write | Cancel a Sprint that has not been closed; its Tickets return to the backlog per Core's rules |
| `sprint_delete_preview` | `plan:read` | read | Read the visible linked Ticket counts and version for a planned or canceled Sprint |
| `sprint_delete` | `plan:write` | write | Delete a planned or canceled Sprint, keeping its Tickets and existing historical results |
| `sprint_close_preview` | `plan:read` | read | What closing the Sprint would do: finished and unfinished Tasks and the Sprints that could take the rest; every list paged with `limit` (up to 100) and `cursor` (`totals`, `nextCursor`), so unfinished Tasks are never cut |
| `sprint_complete` | `plan:write` | write | Close an ACTIVE Sprint: the results are frozen, unfinished Tasks go to carryToSprintId or the backlog, optionally archive the finished work |
| `sprint_create` | `plan:write` | write | Create a Sprint in a Project (dates are inclusive, startsOn <= endsOn) |
| `sprint_report` | `plan:read` | read | The figures of one Sprint (scope, completed, burndown) as the person may see them; `burndown` and `changes` newest first, `tickets` in the web app's order, paged with `limit` (up to 100) and `cursor` (`totals`, `nextCursor`) |
| `sprint_results` | `plan:read` | read | The frozen results of a closed Sprint, paged with `limit` (up to 100) and `cursor` (`total`, `nextCursor`) |
| `sprint_start` | `plan:write` | write | Make a PLANNED Sprint ACTIVE (several Sprints may be active at once) |
| `sprint_update` | `plan:write` | write | Change name, goal, dates, time zone or estimate unit of a Sprint |
| `ticket_assign_sprint` | `plan:write` | write | Assign a Ticket to a Sprint, or remove it (sprintId null) |
| `ticket_set_milestones` | `plan:write` | write | Replace the Milestones of a Ticket with the given list (empty list clears) |
| `view_create` | `plan:write` | write | Save a view (filters, sorting, grouping) in a Project, personal or shared with the Project |
| `view_create_workspace` | `plan:write` | write | Save a personal view for a Workspace or Team scope |
| `view_delete` | `plan:write` | write | Delete a saved view (the Tickets are untouched) |
| `view_list` | `plan:read` | read | Saved views of a Project: shared ones and the person's own, with id, layout, definition and `version` |
| `view_list_workspace` | `plan:read` | read | The person's own saved views of a Workspace or Team scope (targetKind WORKSPACE, or TEAM with teamId) |
| `view_update` | `plan:write` | write | Rename a view or change its layout or definition |
| `work_list` | `plan:read` | read | Tickets across the Projects the person can read in a Workspace or Team (the My Work / team work dataset), by lens ALL, ASSIGNED, CREATED or WATCHING, paged with `cursor` (limit up to 50) |
### project
| Tool | Scope | Risk | What it does |
| `label_create` | `project:write` | write | Create a label in a Project (Project admins); the name is 1 to 50 characters |
| `label_group_create` | `project:write` | write | Create a label group in a Project (Project editors and admins, as for labels); at most 50 per Project, the name is 1 to 50 characters and unique ignoring case (PFI-169) |
| `label_group_delete` | `project:write` | write | Delete a label group only: its labels stay, in no group, and no Ticket changes; needs `expectedVersion` |
| `label_group_list` | `project:read` | read | List the label groups of a Project in order, with each group's selection (`MULTIPLE` or `SINGLE`) and version |
| `label_group_update` | `project:write` | write | Rename a label group, change its selection or its place in the order; to `SINGLE` while a live Ticket carries two of its labels is refused with `label_group_conflict` and the Tickets to settle |
| `label_list` | `project:read` | read | List the labels of a Project (ids for ticket_create/ticket_update labelIds) |
| `label_move` | `project:write` | write | Put a label into a label group, or take it out of its group (`groupId` null); into a `SINGLE` group refused with `label_group_conflict` while a live Ticket would carry two of its labels |
| `project_calendar_get` | `project:read` | read | Read the Project's work calendar (time zone, weekly working hours, holidays, version) used to derive planned ends; says when none is set |
| `project_calendar_put` | `project:write` | write | Create (expectedVersion 0) or replace the Project's work calendar (Project admins) |
| `project_create` | `project:write` | write | Create a Project in a Workspace (Workspace owner or admin only); with `idempotencyKey` a retry returns the Project that was made |
| `project_designation_set` | `project:manage` | administrative | Allow a direct EDITOR to waive dependencies and/or manage pins (Project admins) |
| `project_lifecycle` | `project:manage` | administrative | Archive, unarchive, move to the trash or restore from the trash a Project (Project admins only) |
| `channel_lifecycle` | `project:manage` | administrative | Archive, unarchive, move to the trash or restore from the trash a channel (its manager, its Project's admin, or a Workspace owner or admin for a public Workspace-wide channel) |
| `space_trash_list` | `project:read` | read | The Projects and channels the person may restore from the trash, newest first |
| `project_get` | `project:read` | read | Read one Project: name, ticket prefix, estimate unit, its workflow states (with the workflow version), labels and ticket types |
| `project_grant_remove` | `project:manage` | administrative | Remove a person's direct Project role (Project admins) |
| `project_grant_set` | `project:manage` | administrative | Give a person a direct role (ADMIN, EDITOR, VIEWER) in a Project, or change it |
| `project_join_guide` | `project:read` | read | For a Project you can see but do not take part in: up to 3 people to ask (contactScope PROJECT_ADMINS: admins, display name only; WORKSPACE_ADMINS: Workspace owners and admins when it has none) |
| `project_members_list` | `project:read` | read | List the active people a Ticket in this Project can be assigned to (Project participants) |
| `project_permissions_get` | `project:read` | read | Read the Project's access: direct grants, Team participation and designations |
| `project_pin_add` | `project:write` | write | Pin a Ticket or a link to the Project (people allowed to manage pins) |
| `project_pin_order` | `project:write` | write | Put a pin of the Project in front of another pin, or last; the order is shared by everyone who sees the Project |
| `project_pin_remove` | `project:write` | write | Remove a pin from a Project (people allowed to manage pins) |
| `project_pins_list` | `project:read` | read | List the pinned Tickets and links of a Project |
| `project_prefix_check` | `project:read` | read | Check that a ticket prefix (or one derived from a name) is free in a Workspace before project_create |
| `project_private_channels_list` | `project:read` | read | List the Project's private Channels (names and counts only, never messages) for its admins |
| `project_team_link` | `project:manage` | administrative | Link a Team to a Project so it can be given a role there (Project admins) |
| `project_team_members_list` | `project:read` | read | List the members of a Team linked to the Project (Project admins only) |
| `project_team_participation_set` | `project:manage` | administrative | Let a linked Team's members into the Project with a role, or end it with role null (Project admins) |
| `project_team_unlink` | `project:manage` | administrative | Unlink a Team from a Project; its members lose the access that came through it (Project admins) |
| `project_ticket_types` | `project:read` | read | List the ticket types of a Project (ids for ticket_create typeId) |
| `project_update` | `project:write` | write | Change a Project setting (today: the estimate unit; Project admins) |
| `ticket_template_create` | `project:write` | write | Create a ticket template in a Project (Project admins): a name and any of a title, a description, a type, a priority, an assignee, labels and an estimate (PFI-150) |
| `ticket_template_delete` | `project:write` | write | Delete a ticket template (Project admins); Tickets made from it are not touched; needs `expectedVersion` |
| `ticket_template_get` | `project:read` | read | Read one ticket template with its version and the values you cannot use now (`unavailable`) |
| `ticket_template_list` | `project:read` | read | List the ticket templates of a Project (Project editors and admins): defaults to start a new Ticket from; a client reads one and sends an ordinary `ticket_create` |
| `ticket_template_update` | `project:write` | write | Change a ticket template (Project admins), or set or clear the Project's default (`isDefault`); needs `expectedVersion` |
| `workflow_draft_discard` | `project:write` | write | Delete your own private workflow draft of a Project (Project admins); the workflow is not changed |
| `workflow_draft_save` | `project:write` | write | Save a workflow definition as your own private draft (Project admins) without changing the workflow; the admin applies it in the web editor or with `workflow_apply` |
| `workflow_apply` | `project:write` | write | Replace a Project's workflow mode and transitions with a complete definition (Project admins); validateOnly reports errors, warnings and impact first. The system rules cannot be changed. |
| `workflow_state_create` | `project:write` | write | Add a state to a Project's workflow (Project admins); the name is 1 to 80 characters |
| `workflow_state_delete` | `project:manage` | destructive | Delete a workflow state of a Project (Project admin only) |
| `workflow_state_update` | `project:write` | write | Rename, re-categorize, reorder, make initial or set the WIP limit of a workflow state (Project admins) |
### search
| Tool | Scope | Risk | What it does |
| `search` | `search:read` | read | Search a Workspace with Penfii search syntax |
### ticket
| Tool | Scope | Risk | What it does |
| `project_changes_list` | `ticket:read` | read | Read which Tickets of a Project changed after a position |
| `project_workflow` | `ticket:read` | read | List the workflow of a Project: states (id, name, category, position), the workflow version, the mode (FLEXIBLE or CONTROLLED) and the transitions (id, name, from, to, filters; admins also see their rules). Use the state ids with ticket_create (statusId) and ticket_change_status. |
| `ticket_activity_list` | `ticket:read` | read | Read the activity feed of one Ticket, newest first, with who did it and through which client (web or an MCP client) |
| `ticket_archive` | `ticket:write` | write | Archive a Ticket (Project admins; a person who is not an admin and cannot read the Ticket, because it belongs to a private channel they are not in, gets `not_found`, as the route does): it stays readable but leaves the default lists |
| `ticket_bulk_update` | `ticket:write` | write | Apply one change (state, assignee, priority, labels, sprint, milestones, archive, trash) to up to 100 Tickets |
| `ticket_change_status` | `ticket:write` | write | Move a Ticket to another workflow state; optional `transitionId`, `inputs`, `reason`, `comment` for transitions that ask for them |
| `ticket_child_candidates` | `ticket:read` | read | List the existing Tickets that can be added now as children of an Epic or a Task (same Project, editable by the person, with the current parent and Sprint change); add one with `ticket_update` |
| `ticket_children_list` | `ticket:read` | read | List the child Tickets (Tasks of an Epic, Subtasks of a Task) the person can see, as compact items |
| `ticket_comment` | `ticket:write` | write | Add a comment to a Ticket the person can read |
| `ticket_comment_delete` | `ticket:write` | destructive | Delete a comment (the author, a Project admin or a Channel manager may) |
| `ticket_comment_edit` | `ticket:write` | write | Replace the whole text of a comment the person wrote (only the author edits a comment) on a Ticket they can read; pass the body as {"format":"markdown","value":"..."} using the format wrapper |
| `ticket_comments_list` | `ticket:read` | read | Read the comments on one Ticket, oldest first |
| `ticket_copy` | `ticket:write` (and `file:read`, `file:write` with `include.attachments`) | write | Make a new, independent Ticket from an existing one, in the same or another Project of the Workspace; `statusId` picks the state it ends in (reached by a normal transition, so the workflow's rules apply) |
| `ticket_mirrors_list` | `ticket:read` | read | List the Boards a Ticket is also shown on (its Mirrors), only the placements the person may see |
| `ticket_mirror_add` | `ticket:write` | write | Show a Ticket as a card on another Project's Board without copying it; nothing is counted twice |
| `ticket_mirror_place` | `ticket:write` | write | Put a Mirror in another column or place of its own Board; not a status change |
| `ticket_mirror_remove` | `ticket:write` | write | Take one Mirror off a Board; the Ticket stays |
| `ticket_move_to_project` | `ticket:write` | write | Move a Ticket to another Project of the Workspace (same id, new key; old keys keep resolving); dryRun returns the plan |
| `ticket_by_key` | `ticket:read` | read | Resolve a Ticket key, current or previous, to the Ticket |
| `ticket_create` | `ticket:write` | write | Create a Ticket in a Project the person can edit, with the same fields as the web app (labels, type, estimate, schedule, parent, channel, already-uploaded files) |
| `ticket_get` | `ticket:read` | read | Read one Ticket: title, description, status (statusId; names are in project_workflow), assignee, schedule, relations and the current revisionNo |
| `ticket_list` | `ticket:read` | read | List the live Tickets of a Project the person can read (archived and trashed ones are left out), in board order, with filters by state, assignee, priority, kind, parent, label and title text |
| `ticket_move` | `ticket:write` | write | Change a Ticket's place in the Project's shared order (afterId, beforeId or position first/last) and, optionally, its workflow state |
| `ticket_references_list` | `ticket:read` | read | List the Docs, messages and Tickets that link to this Ticket (backlinks) the person may see |
| `ticket_restore_from_trash` | `ticket:write` | write | Bring a trashed Ticket back (Project admins) |
| `ticket_restore_revision` | `ticket:write` | write | Copy chosen fields from a past revision back onto the Ticket as a new revision (history is kept); the answer's `restore` lists the fields that were changed (`applied`) and those that could not be (`skipped`, with the reason); one equal already is in neither |
| `ticket_revision_get` | `ticket:read` | read | Read one past revision of a Ticket: who and when, what changed from the previous revision and compared with the current Ticket (field, from, to), and which fields ticket_restore_revision can bring back; `include: "snapshot"` adds the fields and description as the revision stored them (not comments, attachments, dependencies, Sprints or Milestones) |
| `ticket_revisions_list` | `ticket:read` | read | List the saved revisions of one Ticket (newest first): number, who, when, and the revision a restore copied from |
| `ticket_transition_options` | `ticket:read` | read | List the workflow paths from a Ticket's current state (or to toStatusId): the transitionId and name, whether the person may use it now (and the code if not), the inputs it asks for with whether the Ticket already has them, and whether a reason or comment is required. Use it before ticket_change_status when a transition needs input. |
| `ticket_trash` | `ticket:write` | write | Move a Ticket to the Project's trash (Project admins) |
| `ticket_unarchive` | `ticket:write` | write | Bring an archived Ticket back into the default lists (Project admins) |
| `ticket_update` | `ticket:write` | write | Change fields of one Ticket (title, description, assignee, priority, due date, labels, parent, type, estimate, schedule) in one revision; only the fields you pass change, null clears where allowed |
| `ticket_watcher_add` | `ticket:write` | write | Add a person (user id from member_search) who can read the Ticket as a watcher (Project editors) |
| `ticket_watcher_remove` | `ticket:write` | write | Stop another person following the Ticket (Project editors) |
| `ticket_watchers_list` | `ticket:read` | read | Who follows the Ticket and can still read it, plus whether you follow it (myMode) and may manage watchers |
### workspace
| Tool | Scope | Risk | What it does |
| `workspace_list` | `workspace:read` | read | List the Workspaces the signed-in person belongs to and where MCP access is turned on |
| `workspace_mcp_policy` | `workspace:read` | read | Show which kinds of MCP access (write, destructive, administrative) a Workspace administrator has allowed |
| `workspace_overview` | `workspace:read` | read | Show the Teams, Projects, Channels and direct messages the person can see in one Workspace. A large Workspace is answered in part (16 KB): `truncated` gives the totals of the cut lists and `notice` says how to read the rest with `section` and `cursor` |
| `workspace_web_only` | `workspace:read` | read | List what MCP never does directly (account security, push registration, role changes to OWNER/ADMIN, forced removal, permanent delete, webhook secrets, admin recovery) and where in the web app a person does it |
